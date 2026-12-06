import knexFactory from 'knex';
import { PgCertificateStore } from '../src/services/db';
import { ingestProviderEvents } from '../src/services/certificate-ingestion';
import { CertificateRecord } from '../src/models/certificate';
import { POOL, ZERO, key, poolReg, mismatchedPolicyReg, ev, serve } from './helpers/calidus-registrations';

// Runs against PostgreSQL when TEST_DATABASE_URL is set, as pg-store.test.ts does.
const url = process.env.TEST_DATABASE_URL;
if (url && !/test/i.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL must name a test database');
const describeWithDb = url ? describe : describe.skip;

const base = (over: Partial<CertificateRecord>): CertificateRecord => ({
  id: `${over.txHash}-867`,
  txHash: 'x',
  blockHeight: 1,
  slot: 10,
  blockIndex: 0,
  provider: 'test',
  metadataKey: 867,
  rawPayload: {},
  parsedPayload: { version: 2 },
  certificateType: 'cip-151',
  status: 'valid',
  observedAt: '2026-12-05T00:00:00.000Z',
  validatedAt: '2026-12-05T00:00:00.000Z',
  scopeType: 'pool',
  scopeId: POOL,
  nonce: 1,
  ...over,
});

describeWithDb('scope type on PostgreSQL', () => {
  const admin = knexFactory({ client: 'pg', connection: url, migrations: { directory: './migrations', extension: 'ts' } });
  let store: PgCertificateStore;
  let api: Awaited<ReturnType<typeof serve>>;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    await admin.migrate.rollback(undefined, true);
    await admin.migrate.latest();
    store = new PgCertificateStore();
  });
  afterAll(async () => {
    await store.close();
    await admin.destroy();
  });
  beforeEach(async () => {
    await admin('certificates').del();
    api = await serve(store);
  });
  afterEach(async () => {
    await api.close();
  });

  it('keeps policy, pool and null scope_type rows apart', async () => {
    await store.upsertCertificate(base({ txHash: 'as-policy', scopeType: 'policy', certificateType: 'cip-88', nonce: 5, parsedPayload: { version: 1 } }));
    await store.upsertCertificate(base({ txHash: 'as-pool', scopeType: 'pool', nonce: 3, parsedPayload: { version: 2, calidusKey: `0x${key(1)}` } }));
    await store.upsertCertificate(base({ txHash: 'as-null', scopeType: undefined, nonce: 9, parsedPayload: { version: 2, calidusKey: `0x${key(2)}` } }));
    expect((await store.getLatestCertificate(POOL, undefined, 'pool'))?.txHash).toBe('as-pool');
    expect((await store.getLatestCertificate(POOL, undefined, 'policy'))?.txHash).toBe('as-policy');
    expect(await store.getMaxNonce(POOL, 'pool')).toBe(3);
    expect(await store.getMaxNonce(POOL, 'policy')).toBe(5);
    const r = await api.get(`scope=pool&id=${POOL}`);
    expect(r.body.data.txHash).toBe('as-pool');
    expect(r.body.calidus.key).toBe(key(1));
    const p = await api.get(`scope=policy&id=0x${POOL.toUpperCase()}`);
    expect(p.body.data.txHash).toBe('as-policy');
    expect(p.body.calidus).toBeUndefined();
  });

  it('a policy row with a pool id does not block that pool\'s next registration', async () => {
    await ingestProviderEvents([ev(poolReg(100, key(1)), { height: 1000, index: 0 })], store);
    await store.upsertCertificate(base({ txHash: 'policy-high', scopeType: 'policy', certificateType: 'cip-88', nonce: 2 ** 62, blockHeight: 1001, parsedPayload: { version: 1 } }));
    const rows = await ingestProviderEvents([ev(poolReg(200, ZERO), { height: 1002, index: 0 })], store);
    expect(rows[0].record.status).toBe('valid');
    expect((await api.get(`scope=pool&id=${POOL}`)).body.calidus.status).toBe('revoked');
  });

  it.each([1, 2] as const)('a version %i registration whose policy id is not the script hash is invalid and changes nothing', async (version) => {
    await ingestProviderEvents([ev(poolReg(100, key(1)), { height: 1000, index: 0 })], store);
    const [forged] = await ingestProviderEvents([ev(mismatchedPolicyReg(POOL, 2 ** 62, version, key(5)), { height: 1001, index: 0 })], store);
    expect(forged.record.status).toBe('invalid');
    expect((await api.get(`scope=pool&id=${POOL}`)).body.calidus.key).toBe(key(1));
    expect((await api.get(`scope=policy&id=${POOL}`)).status).toBe(404);
    expect(await store.getMaxNonce(POOL, 'pool')).toBe(100);
    expect((await ingestProviderEvents([ev(poolReg(200, key(2)), { height: 1002, index: 0 })], store))[0].record.status).toBe('valid');
  });

  it('answers data and calidus from one registration when a block index is missing', async () => {
    await ingestProviderEvents([ev(poolReg(10, key(1)), { height: 2000, index: 3 }), ev(poolReg(11, key(2)), { height: 2000 })], store);
    const r = await api.get(`scope=pool&id=${POOL}`);
    expect(r.body.data.nonce).toBe(11);
    expect(r.body.calidus.key).toBe(key(2));
  });

  it('answers 400 for a slot or id Postgres would reject, and stays up', async () => {
    expect((await api.get(`scope=pool&id=${POOL}&slot=abc`)).status).toBe(400);
    expect((await api.get('scope=pool&id=%00')).status).toBe(400);
    expect((await api.get(`scope=pool&id=${POOL}`)).status).toBe(404);
  });
});
