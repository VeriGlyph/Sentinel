import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { certificatesRouter } from '../src/routes/certificates';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { CertificateRecord } from '../src/models/certificate';
import { calidusId } from '../src/lib/calidus';

// CIP-151, 7. Calidus Key, Bech32 Encoding: Stake Pool Calidus Key Example.
const EXAMPLE_KEY = '57758911253f6b31df2a87c10eb08a2c9b8450768cb8dd0d378d93f7c2e220f0';
const EXAMPLE_ID = 'calidus15yt3nqapz799tvp2lt8adttt29k6xa2xnltahn655tu4sgcph42p7';
const ZERO = '0'.repeat(64);
const POOL = 'ab'.repeat(28);

const keyN = (n: number) => n.toString(16).padStart(2, '0').repeat(32);

let counter = 0;
function row(over: Partial<CertificateRecord> & { calidus?: string; version?: number }): CertificateRecord {
  const n = ++counter;
  const { calidus, version, ...rest } = over;
  return {
    id: `tx${n}-867`,
    txHash: `tx${n}`,
    blockHeight: 100 + n,
    slot: 1000 + n,
    blockIndex: 0,
    provider: 'test',
    metadataKey: 867,
    rawPayload: {},
    parsedPayload: { version: version ?? 2, calidusKey: calidus ? `0x${calidus}` : undefined },
    certificateType: 'cip-151',
    status: 'valid',
    observedAt: '2026-12-05T00:00:00Z',
    scopeType: 'pool',
    scopeId: POOL,
    nonce: n,
    ...rest,
  };
}

describe('GET /certificates/latest', () => {
  let server: Server;
  let base: string;
  let store: InMemoryCertificateStore;

  beforeEach(async () => {
    store = new InMemoryCertificateStore();
    const app = express();
    app.use('/certificates', certificatesRouter(store));
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/certificates/latest`;
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const get = async (query: string) => {
    const res = await fetch(`${base}?${query}`);
    return { status: res.status, body: (await res.json()) as any };
  };
  const put = (r: CertificateRecord) => store.upsertCertificate(r);

  describe('scope', () => {
    it('answers each scope type with its own row when one id is stored under both', async () => {
      await put(row({ scopeType: 'policy', certificateType: 'cip-88', txHash: 'as-policy', id: 'as-policy-867', nonce: 5 }));
      await put(row({ scopeType: 'pool', txHash: 'as-pool', id: 'as-pool-867', nonce: 3, calidus: keyN(1) }));
      const policy = await get(`scope=policy&id=${POOL}`);
      const pool = await get(`scope=pool&id=${POOL}`);
      expect(policy.body.data.txHash).toBe('as-policy');
      expect(pool.body.data.txHash).toBe('as-pool');
    });

    it('does not answer a policy lookup with a pool row, or the other way round', async () => {
      await put(row({ calidus: keyN(1) }));
      expect((await get(`scope=policy&id=${POOL}`)).status).toBe(404);
      const other = 'cd'.repeat(28);
      await put(row({ scopeType: 'policy', scopeId: other, certificateType: 'cip-88' }));
      expect((await get(`scope=pool&id=${other}`)).status).toBe(404);
    });

    it('rejects a missing or unknown scope', async () => {
      expect((await get(`id=${POOL}`)).status).toBe(400);
      expect((await get(`scope=stake&id=${POOL}`)).status).toBe(400);
    });

    it('does not let the cache cross scopes', async () => {
      await put(row({ scopeType: 'pool', txHash: 'as-pool', id: 'as-pool-867', calidus: keyN(1) }));
      expect((await get(`scope=pool&id=${POOL}`)).status).toBe(200);
      expect((await get(`scope=pool&id=${POOL}`)).body.cached).toBe(true);
      expect((await get(`scope=policy&id=${POOL}`)).status).toBe(404);
      await put(row({ scopeType: 'policy', certificateType: 'cip-88', txHash: 'as-policy', id: 'as-policy-867' }));
      const policy = await get(`scope=policy&id=${POOL}`);
      expect(policy.body.data.txHash).toBe('as-policy');
      expect(policy.body.calidus).toBeUndefined();
    });

    it('gives a policy scope no calidus object', async () => {
      await put(row({ scopeType: 'policy', certificateType: 'cip-88', version: 1 }));
      expect((await get(`scope=policy&id=${POOL}`)).body.calidus).toBeUndefined();
    });
  });

  describe('calidus status', () => {
    it('is none when no registration set a key', async () => {
      await put(row({}));
      const { body } = await get(`scope=pool&id=${POOL}`);
      expect(body.calidus).toEqual({ status: 'none' });
    });

    it('is active with the key, its id and the registration that set it', async () => {
      await put(row({ txHash: 'set', id: 'set-867', nonce: 7, calidus: EXAMPLE_KEY }));
      const { body } = await get(`scope=pool&id=${POOL}`);
      expect(body.calidus).toEqual({ status: 'active', key: EXAMPLE_KEY, id: EXAMPLE_ID, txHash: 'set', nonce: 7 });
    });

    it('keeps the key when a later registration omits key 7', async () => {
      await put(row({ txHash: 'set', id: 'set-867', calidus: keyN(1) }));
      await put(row({ txHash: 'later', id: 'later-867' }));
      const { body } = await get(`scope=pool&id=${POOL}`);
      expect(body.data.txHash).toBe('later');
      expect(body.calidus.status).toBe('active');
      expect(body.calidus.key).toBe(keyN(1));
      expect(body.calidus.txHash).toBe('set');
    });

    it('is replaced by a later key', async () => {
      await put(row({ calidus: keyN(1) }));
      await put(row({ txHash: 'newer', id: 'newer-867', calidus: keyN(2) }));
      const { body } = await get(`scope=pool&id=${POOL}`);
      expect(body.calidus.key).toBe(keyN(2));
      expect(body.calidus.txHash).toBe('newer');
    });

    it('is revoked by an all-zero key, with no key and no id', async () => {
      await put(row({ calidus: keyN(1) }));
      await put(row({ txHash: 'revoke', id: 'revoke-867', nonce: 99, calidus: ZERO }));
      const { body } = await get(`scope=pool&id=${POOL}`);
      expect(body.calidus).toEqual({ status: 'revoked', txHash: 'revoke', nonce: 99 });
    });

    it('stays revoked through a registration that omits key 7', async () => {
      await put(row({ calidus: keyN(1) }));
      await put(row({ calidus: ZERO }));
      await put(row({}));
      expect((await get(`scope=pool&id=${POOL}`)).body.calidus.status).toBe('revoked');
    });

    it('is active again with a new key after a revocation', async () => {
      await put(row({ calidus: keyN(1) }));
      await put(row({ calidus: ZERO }));
      await put(row({ txHash: 'again', id: 'again-867', calidus: keyN(3) }));
      const { body } = await get(`scope=pool&id=${POOL}`);
      expect(body.calidus.status).toBe('active');
      expect(body.calidus.key).toBe(keyN(3));
    });

    it('is never changed by an invalid registration', async () => {
      await put(row({ txHash: 'good', id: 'good-867', calidus: keyN(1) }));
      await put(row({ status: 'invalid', calidus: ZERO }));
      await put(row({ status: 'invalid', calidus: keyN(2) }));
      await put(row({ status: 'unparsed', calidus: keyN(2) }));
      await put(row({ status: 'rolled_back', calidus: keyN(2) }));
      const { body } = await get(`scope=pool&id=${POOL}`);
      expect(body.calidus.key).toBe(keyN(1));
      expect(body.calidus.txHash).toBe('good');
    });

    it('follows the highest nonce, with chain position only as a tie-break', async () => {
      await put(row({ blockHeight: 500, nonce: 20, calidus: keyN(2), txHash: 'higher-nonce', id: 'hn-867' }));
      await put(row({ blockHeight: 600, nonce: 10, calidus: keyN(1), txHash: 'later-block', id: 'lb-867' }));
      const { body } = await get(`scope=pool&id=${POOL}`);
      expect(body.calidus.key).toBe(keyN(2));
      expect(body.data.txHash).toBe('higher-nonce');
    });
  });

  describe('calidus id', () => {
    it('reproduces the CIP-151 example', () => {
      expect(calidusId(EXAMPLE_KEY)).toBe(EXAMPLE_ID);
    });
    it('refuses the all-zero key and a malformed one', () => {
      expect(() => calidusId(ZERO)).toThrow();
      expect(() => calidusId('abcd')).toThrow();
    });
  });
});
