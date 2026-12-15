import { promises as dns } from 'dns';
import * as http from 'http';
import { AddressInfo } from 'net';
import {
  assertSafeWebhookUrl,
  isBlockedIp,
  safeLookup,
  safeWebhookPost,
  UnsafeWebhookUrlError,
  validateWebhookUrlSyntax,
} from './ssrf-guard';

describe('ssrf-guard', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
  });
  afterEach(() => {
    process.env = { ...OLD };
    jest.restoreAllMocks();
  });

  describe('isBlockedIp', () => {
    it.each([
      '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1',
      '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
      '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::a00:1', '2002:7f00:1::',
    ])('blocks %s', (ip) => expect(isBlockedIp(ip)).toBe(true));

    it.each(['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
      'allows public %s',
      (ip) => expect(isBlockedIp(ip)).toBe(false),
    );

    it('fails closed on non-IP input', () => expect(isBlockedIp('not-an-ip')).toBe(true));
  });

  describe('validateWebhookUrlSyntax', () => {
    it.each([
      'http://127.0.0.1/hook',
      'http://localhost:3000/hook',
      'http://api.localhost/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[::1]/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://2130706433/hook', // decimal form of 127.0.0.1
      'http://0x7f.1/hook',
      'http://0177.0.0.1/hook',
      'http://10.1.2.3/hook',
      'ftp://example.com/hook',
      'file:///etc/passwd',
      'http://user:pass@example.com/hook',
      'not a url',
    ])('rejects %s', (u) => expect(() => validateWebhookUrlSyntax(u)).toThrow(UnsafeWebhookUrlError));

    it('accepts public http/https URLs outside production', () => {
      expect(() => validateWebhookUrlSyntax('https://hooks.example.com/chronos')).not.toThrow();
      expect(() => validateWebhookUrlSyntax('http://hooks.example.com/chronos')).not.toThrow();
    });

    it('requires https in production', () => {
      process.env.NODE_ENV = 'production';
      expect(() => validateWebhookUrlSyntax('http://hooks.example.com/x')).toThrow(/https/);
      expect(() => validateWebhookUrlSyntax('https://hooks.example.com/x')).not.toThrow();
    });

    it('allows private targets only via the dev flag, and never in production', () => {
      process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS = 'true';
      expect(() => validateWebhookUrlSyntax('http://127.0.0.1:9000/hook')).not.toThrow();
      process.env.NODE_ENV = 'production';
      expect(() => validateWebhookUrlSyntax('https://127.0.0.1/hook')).toThrow(UnsafeWebhookUrlError);
    });
  });

  describe('assertSafeWebhookUrl (DNS)', () => {
    it('rejects a public-looking name that resolves to an internal address', async () => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.7', family: 4 }] as any);
      await expect(assertSafeWebhookUrl('https://evil.example.com/x')).rejects.toThrow(/private or reserved/);
    });

    it('rejects when any one of several records is internal', async () => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ] as any);
      await expect(assertSafeWebhookUrl('https://mixed.example.com/x')).rejects.toThrow(UnsafeWebhookUrlError);
    });

    it('accepts a hostname that does not resolve yet (re-checked at delivery)', async () => {
      jest.spyOn(dns, 'lookup').mockRejectedValue(Object.assign(new Error('nx'), { code: 'ENOTFOUND' }));
      await expect(assertSafeWebhookUrl('https://not-yet.example.com/x')).resolves.toBeInstanceOf(URL);
    });
  });

  describe('delivery-time pinning', () => {
    it('safeLookup refuses names that rebind to internal addresses', (done) => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '169.254.169.254', family: 4 }] as any);
      safeLookup('rebind.example.com', { all: true }, (err) => {
        expect(err).toBeInstanceOf(UnsafeWebhookUrlError);
        done();
      });
    });

    it('safeLookup returns validated addresses for public names', (done) => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
      safeLookup('ok.example.com', {}, (err, address, family) => {
        expect(err).toBeNull();
        expect([address, family]).toEqual(['93.184.216.34', 4]);
        done();
      });
    });

    it('safeWebhookPost never connects when the host rebinds internally', async () => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any);
      await expect(
        safeWebhookPost('http://rebind.example.com/hook', { headers: {}, body: '{}', timeoutMs: 2000 }),
      ).rejects.toBeInstanceOf(UnsafeWebhookUrlError);
    });
  });

  describe('safeWebhookPost against a local server (private networks allowed for the test)', () => {
    let server: http.Server;
    let base: string;
    let hits: string[];

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        hits.push(req.url ?? '');
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
          return res.end();
        }
        if (req.url === '/big') {
          return res.end('x'.repeat(500_000));
        }
        if (req.url === '/slow') {
          return; // never answers
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => {
      server.closeAllConnections?.();
      server.close();
    });
    beforeEach(() => {
      hits = [];
      process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS = 'true';
    });

    it('delivers a normal POST', async () => {
      const r = await safeWebhookPost(`${base}/ok`, { headers: { 'Content-Type': 'application/json' }, body: '{"a":1}', timeoutMs: 2000 });
      expect([r.ok, r.status, r.text]).toEqual([true, 200, 'ok']);
    });

    it('does not follow redirects (surfaces the 3xx and its target)', async () => {
      const r = await safeWebhookPost(`${base}/redirect`, { headers: {}, body: '{}', timeoutMs: 2000 });
      expect(r.status).toBe(302);
      expect(r.ok).toBe(false);
      expect(r.redirectedTo).toBe('http://169.254.169.254/latest/meta-data/');
      expect(hits).toEqual(['/redirect']);
    });

    it('caps the response size', async () => {
      const r = await safeWebhookPost(`${base}/big`, { headers: {}, body: '{}', timeoutMs: 2000, maxResponseBytes: 1024 });
      expect(r.text.length).toBeLessThanOrEqual(1024);
    });

    it('enforces the hard timeout', async () => {
      await expect(safeWebhookPost(`${base}/slow`, { headers: {}, body: '{}', timeoutMs: 150 })).rejects.toMatchObject({
        name: 'TimeoutError',
      });
    });

    it('blocks the same local server when private networks are not allowed', async () => {
      delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
      await expect(safeWebhookPost(`${base}/ok`, { headers: {}, body: '{}', timeoutMs: 2000 })).rejects.toBeInstanceOf(
        UnsafeWebhookUrlError,
      );
      expect(hits).toEqual([]);
    });
  });
});
