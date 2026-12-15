import { promises as dns } from 'dns';
import * as http from 'http';
import * as https from 'https';
import { BlockList, isIP } from 'net';

/**
 * SSRF protection for tenant-supplied webhook URLs.
 *
 * Defence in depth:
 *  1. Syntactic checks at registration (scheme, credentials, blocked names, literal IPs, resolved IPs).
 *  2. At delivery time the connection is made through a `lookup` that validates every resolved address and
 *     connects to exactly that address, so DNS rebinding (public at registration, internal at delivery)
 *     cannot reach internal hosts.
 *  3. Redirects are never followed (a public URL can 302 to http://169.254.169.254/).
 *  4. Response bodies are size-capped.
 *
 * Private networks can be allowed for local development/tests with WEBHOOK_ALLOW_PRIVATE_NETWORKS=true;
 * that flag is ignored when NODE_ENV=production.
 */

export class UnsafeWebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeWebhookUrlError';
  }
}

const blocked = new BlockList();
const v4: [string, number][] = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];
for (const [net, prefix] of v4) blocked.addSubnet(net, prefix, 'ipv4');
const v6: [string, number][] = [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
  ['2001:db8::', 32], // documentation
  ['100::', 64], // discard-only
];
for (const [net, prefix] of v6) blocked.addSubnet(net, prefix, 'ipv6');

/** Extracts the embedded IPv4 from IPv4-mapped (::ffff:a.b.c.d), NAT64 (64:ff9b::/96) and 6to4 (2002::/16). */
function embeddedIPv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const dotted = lower.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hexMapped = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  const sixToFour = lower.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/);
  if (sixToFour) {
    const hi = parseInt(sixToFour[1], 16);
    const lo = parseInt(sixToFour[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return true; // not an IP: fail closed
  if (family === 4) return blocked.check(ip, 'ipv4');
  const mapped = embeddedIPv4(ip);
  if (mapped && blocked.check(mapped, 'ipv4')) return true;
  return blocked.check(ip, 'ipv6');
}

export function privateNetworksAllowed(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS === 'true';
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.intranet', '.corp', '.home', '.lan'];
const BLOCKED_HOSTS = new Set(['localhost', 'metadata', 'metadata.google.internal', 'instance-data']);

function hostnameOf(url: URL): string {
  // WHATWG URL already normalises decimal/octal/hex IPv4 forms (e.g. http://2130706433/ -> 127.0.0.1)
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
}

/** Synchronous checks that need no DNS. Returns the parsed URL. */
export function validateWebhookUrlSyntax(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeWebhookUrlError('Webhook URL is not a valid absolute URL.');
  }
  const allowPrivate = privateNetworksAllowed();
  const isProd = process.env.NODE_ENV === 'production';

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UnsafeWebhookUrlError('Webhook URL must use http or https.');
  }
  if (url.protocol === 'http:' && isProd) {
    throw new UnsafeWebhookUrlError('Webhook URL must use https in production.');
  }
  if (url.username || url.password) {
    throw new UnsafeWebhookUrlError('Webhook URL must not contain credentials.');
  }

  const host = hostnameOf(url);
  if (!host) throw new UnsafeWebhookUrlError('Webhook URL has no host.');
  if (!allowPrivate) {
    if (BLOCKED_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
      throw new UnsafeWebhookUrlError(`Webhook host '${host}' is not allowed.`);
    }
    if (isIP(host) && isBlockedIp(host)) {
      throw new UnsafeWebhookUrlError('Webhook URL points at a private, loopback, link-local or reserved address.');
    }
  }
  return url;
}

/**
 * Registration-time check: syntax plus DNS. Addresses that resolve to blocked ranges are rejected.
 * A hostname that does not resolve yet is accepted (it is re-validated at every delivery).
 */
export async function assertSafeWebhookUrl(rawUrl: string): Promise<URL> {
  const url = validateWebhookUrlSyntax(rawUrl);
  if (privateNetworksAllowed()) return url;
  const host = hostnameOf(url);
  if (isIP(host)) return url;
  try {
    const addrs = await dns.lookup(host, { all: true });
    for (const a of addrs) {
      if (isBlockedIp(a.address)) {
        throw new UnsafeWebhookUrlError(`Webhook host '${host}' resolves to a private or reserved address.`);
      }
    }
  } catch (err) {
    if (err instanceof UnsafeWebhookUrlError) throw err;
    // ENOTFOUND etc.: allowed at registration, enforced again at delivery time
  }
  return url;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: any, family?: number) => void;

/** `lookup` for http(s).request: resolves, validates ALL addresses, and hands back only validated ones. */
export function safeLookup(hostname: string, options: any, callback: LookupCb): void {
  const opts = typeof options === 'function' ? {} : options || {};
  const cb: LookupCb = typeof options === 'function' ? options : callback;
  dns
    .lookup(hostname, { all: true, family: opts.family || 0 })
    .then((addrs) => {
      if (!privateNetworksAllowed()) {
        const bad = addrs.find((a) => isBlockedIp(a.address));
        if (bad) {
          throw new UnsafeWebhookUrlError(`Webhook host '${hostname}' resolves to a blocked address (${bad.address}).`);
        }
      }
      if (opts.all) cb(null, addrs);
      else cb(null, addrs[0].address, addrs[0].family);
    })
    .catch((err) => cb(err as NodeJS.ErrnoException, opts.all ? [] : undefined));
}

export interface SafePostOptions {
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxResponseBytes?: number;
}

export interface SafePostResult {
  ok: boolean;
  status: number;
  /** Response body, truncated to maxResponseBytes. */
  text: string;
  /** Present for 3xx responses: redirects are never followed. */
  redirectedTo?: string;
}

/**
 * POSTs to a tenant-supplied URL with SSRF protection, a hard overall timeout, no redirects and a capped
 * response size. Rejects with UnsafeWebhookUrlError for blocked destinations.
 */
export async function safeWebhookPost(rawUrl: string, opts: SafePostOptions): Promise<SafePostResult> {
  const url = validateWebhookUrlSyntax(rawUrl);
  const maxBytes = opts.maxResponseBytes ?? 64 * 1024;
  const client = url.protocol === 'https:' ? https : http;

  return new Promise<SafePostResult>((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: 'POST',
        headers: { ...opts.headers, 'Content-Length': Buffer.byteLength(opts.body).toString() },
        lookup: safeLookup as any,
        signal: AbortSignal.timeout(opts.timeoutMs),
        agent: false, // never reuse sockets across tenants
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= maxBytes) {
            chunks.push(c);
          } else {
            res.destroy(); // stop reading oversized bodies
          }
        });
        const finish = () => {
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: Buffer.concat(chunks).toString('utf8').slice(0, maxBytes),
            redirectedTo: status >= 300 && status < 400 ? String(res.headers.location ?? '') : undefined,
          });
        };
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', reject);
      },
    );
    req.on('error', (err) => {
      reject(err.name === 'AbortError' ? Object.assign(new Error('Webhook request timeout'), { name: 'TimeoutError' }) : err);
    });
    req.end(opts.body);
  });
}
