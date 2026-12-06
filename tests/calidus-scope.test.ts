import express from 'express';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { ingestProviderEvents } from '../src/services/certificate-ingestion';
import { certificatesRouter } from '../src/routes/certificates';
import { TTLCache } from '../src/services/cache';
import { calidusId } from '../src/lib/calidus';
import { RULES_VERSION } from '../src/services/rejudge';
import { POOL, ZERO, key, poolReg, mismatchedPolicyReg, ev, serve } from './helpers/calidus-registrations';

describe('scope-keyed nonce floor and a single consistent latest answer', () => {
  let store: InMemoryCertificateStore;
  let api: Awaited<ReturnType<typeof serve>>;
  beforeEach(async () => {
    store = new InMemoryCertificateStore();
    api = await serve(store);
  });
  afterEach(async () => {
    await api.close();
  });
  const ingest = async (...events: any[]) => (await ingestProviderEvents(events, store)).map((r) => r.record);

  it('raises RULES_VERSION because the nonce floor changed verdicts', () => {
    expect(RULES_VERSION).toBeGreaterThanOrEqual(2);
  });

  const policyRowNamed = (id: string, nonce: number) => ({
    id: `policy-${nonce}-867`, txHash: `policy-${nonce}`, blockHeight: 1001, slot: 10010, blockIndex: 0, provider: 'test', metadataKey: 867,
    rawPayload: {}, parsedPayload: { version: 1 }, certificateType: 'cip-88', status: 'valid' as const, observedAt: '2026-12-05T00:00:00.000Z',
    scopeType: 'policy', scopeId: id, nonce,
  });

  it('a policy row with a pool id does not block that pool\'s next registration', async () => {
    await ingest(ev(poolReg(100, key(1)), { height: 1000 }));
    await store.upsertCertificate(policyRowNamed(POOL, 2 ** 62));
    const rows = await ingest(ev(poolReg(200, ZERO), { height: 1002 }), ev(poolReg(300, key(2)), { height: 1003 }));
    expect(rows.map((r) => `${r.scopeType}/${r.status}`)).toEqual(['pool/valid', 'pool/valid']);
    const pool = await api.get(`scope=pool&id=${POOL}`);
    expect(pool.body.calidus).toEqual({ status: 'active', key: key(2), id: calidusId(key(2)), txHash: expect.any(String), nonce: 300 });
    expect(await store.getMaxNonce(POOL, 'pool')).toBe(300);
    expect(await store.getMaxNonce(POOL, 'policy')).toBe(2 ** 62);
  });

  describe.each([1, 2] as const)('a version %i native script registration whose policy id is not the script hash', (version) => {
    it('is stored invalid, is not served, and does not raise the pool nonce floor', async () => {
      const [pool] = await ingest(ev(poolReg(100, key(1)), { height: 1000 }));
      const [forged] = await ingest(ev(mismatchedPolicyReg(POOL, 2 ** 62, version, key(5)), { height: 1001 }));
      expect(forged.status).toBe('invalid');
      expect(forged.validationErrors?.join(' ')).toMatch(/policy id does not match the script hash/);
      const served = await api.get(`scope=pool&id=${POOL}`);
      expect(served.body.calidus).toMatchObject({ status: 'active', key: key(1), txHash: pool.txHash });
      expect((await api.get(`scope=policy&id=${POOL}`)).status).toBe(404);
      expect(await store.getMaxNonce(POOL, 'pool')).toBe(100);
      const next = await ingest(ev(poolReg(200, key(2)), { height: 1002 }));
      expect(next[0].status).toBe('valid');
    });
  });

  it('answers data and calidus from the same registration when a block index is missing', async () => {
    await ingest(ev(poolReg(10, key(1)), { height: 2000, index: 3 }), ev(poolReg(11, key(2)), { height: 2000 }));
    const r = await api.get(`scope=pool&id=${POOL}`);
    expect(r.body.data.nonce).toBe(11);
    expect(r.body.calidus.key).toBe(key(2));
  });

  it('follows the highest nonce when a sweep stored a chain-later row with a lower nonce', async () => {
    await ingest(ev(poolReg(50, key(1)), { height: 3001 }), ev(poolReg(60, key(2)), { height: 3000 }));
    const r = await api.get(`scope=pool&id=${POOL}`);
    expect(r.body.data.nonce).toBe(r.body.calidus.nonce);
    expect(r.body.calidus.key).toBe(key(r.body.data.nonce === 60 ? 2 : 1));
  });

  it('serves a body from one read when a write lands during the request', async () => {
    await ingest(ev(poolReg(100, key(1)), { height: 1, index: 0 }));
    const orig = store.getScopeCertificates.bind(store);
    let once = true;
    (store as any).getScopeCertificates = async (id: string) => {
      const rows = await orig(id);
      if (once) {
        once = false;
        await ingestProviderEvents([ev(poolReg(200, ZERO), { height: 2, index: 0 })], store);
      }
      return rows;
    };
    const first = await api.get(`scope=pool&id=${POOL}`);
    expect(first.body.data.nonce).toBe(first.body.calidus.nonce);
    const second = await api.get(`scope=pool&id=${POOL}`);
    expect(second.body.cached).toBeUndefined();
    expect(second.body.calidus.status).toBe('revoked');
  });

  it('accepts a 0x prefix and either case, and rejects a malformed id or slot with 400', async () => {
    await ingest(ev(poolReg(100, key(1)), { height: 50, slot: 500, index: 0 }));
    for (const q of [`id=0x${POOL}`, `id=${POOL.toUpperCase()}`, `id=0X${POOL.toUpperCase()}`, `id=${POOL}&slot=500`]) {
      expect((await api.get(`scope=pool&${q}`)).status).toBe(200);
    }
    for (const q of [`id=${POOL}&slot=abc`, `id=${POOL}&slot=-1`, `id=${POOL}&slot=5e2`, `id=${POOL}&slot=499.9`, `id=${POOL}&slot=`, 'id=%00', `id=${POOL}00`, `id=${POOL.slice(2)}`, `id=%20${POOL}`]) {
      expect((await api.get(`scope=pool&${q}`)).status).toBe(400);
    }
  });

  it('answers 500 instead of crashing when the store rejects', async () => {
    (store as any).getScopeCertificates = async () => {
      throw new Error('boom');
    };
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await api.get(`scope=pool&id=${POOL}`)).status).toBe(500);
    const app = express();
    app.use('/c', certificatesRouter({ ...store, getCertificates: async () => { throw new Error('boom'); }, revision: 0 } as any));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/c/`);
    expect(res.status).toBe(500);
    server.close();
    spy.mockRestore();
  });

  it('bounds the TTL cache, dropping the oldest entries first', () => {
    const cache = new TTLCache<number>(60000, 3);
    for (let i = 0; i < 5; i++) cache.set(`k${i}`, i);
    expect([cache.get('k0'), cache.get('k1'), cache.get('k2'), cache.get('k4')]).toEqual([undefined, undefined, 2, 4]);
  });
});

describe('GET /certificates scopeType filter', () => {
  it('returns rows of one scope type, and rejects an unknown type', async () => {
    const store = new InMemoryCertificateStore();
    const app = express();
    app.use('/certificates', certificatesRouter(store));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}/certificates`;
    const mk = (n: number, scopeType: string) => ({
      id: `t${n}-867`, txHash: `t${n}`, blockHeight: n, slot: n, provider: 'test', metadataKey: 867, rawPayload: {},
      status: 'valid' as const, observedAt: '2026-12-05T00:00:00.000Z', scopeType, scopeId: POOL, nonce: n,
    });
    await store.upsertCertificate(mk(1, 'policy'));
    await store.upsertCertificate(mk(2, 'pool'));
    const list = async (q: string) => {
      const res = await fetch(`${base}?${q}`);
      return { status: res.status, body: (await res.json()) as any };
    };
    expect((await list(`scopeId=${POOL}`)).body.data).toHaveLength(2);
    expect((await list(`scopeId=${POOL}&scopeType=pool`)).body.data.map((r: any) => r.txHash)).toEqual(['t2']);
    expect((await list(`scopeId=${POOL}&scopeType=policy`)).body.data.map((r: any) => r.txHash)).toEqual(['t1']);
    expect((await list(`scopeId=${POOL}&scopeType=stake`)).status).toBe(400);
    server.close();
  });
});
