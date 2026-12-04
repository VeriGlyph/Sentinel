import { readFileSync } from 'fs';
import path from 'path';
import knexFactory from 'knex';
import { PgCertificateStore } from '../src/services/db';
import { ingestProviderEvents } from '../src/services/certificate-ingestion';
import { ProviderEvent } from '../src/providers/provider';
import { CorpusFile, toEvent } from './helpers/registration-corpus';

// Runs against a real PostgreSQL when TEST_DATABASE_URL is set (CI does; locally, any throwaway database).
// Without it the suite is skipped and Jest reports the skip.
const url = process.env.TEST_DATABASE_URL;
const describeWithDb = url ? describe : describe.skip;

const preprod = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/registrations/preprod.json'), 'utf8')) as CorpusFile;
const valid = preprod.txs.filter((t) => t.pinned_status === 'valid' && t.metadatum_json);
const deepest = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/deepest-nesting.json'), 'utf8')) as { payload: unknown };

const event = (txHash: string, payload: unknown, slot: number): ProviderEvent => ({
  txHash,
  blockHeight: slot,
  slot,
  provider: 'test',
  metadataKey: 867,
  payload,
  observedAt: '2026-01-01T00:00:00.000Z',
});

describeWithDb('PgCertificateStore against PostgreSQL', () => {
  const admin = knexFactory({ client: 'pg', connection: url, migrations: { directory: './migrations', extension: 'ts' } });
  let store: PgCertificateStore;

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
    await admin('provider_checkpoints').del();
  });

  it('runs the migrations to the scope and nonce columns', async () => {
    const cols = Object.keys(await admin('certificates').columnInfo());
    expect(cols).toEqual(expect.arrayContaining(['raw_payload', 'scope_id', 'nonce']));
    expect(await admin.migrate.currentVersion()).not.toBe('none');
  });

  it('upserts a registration, reads it back, and replaces it on the same id', async () => {
    const [res] = await ingestProviderEvents([toEvent(valid[0])], store);
    expect(res.record.status).toBe('valid');
    const [row] = await store.getCertificates({ txHash: valid[0].hash });
    expect(row.status).toBe('valid');
    expect(row.rawPayload).toEqual(valid[0].metadatum_json);
    await store.upsertCertificate({ ...res.record, status: 'invalid' });
    expect(await store.getCertificates({ txHash: valid[0].hash })).toHaveLength(1);
    expect((await store.getCertificates({ txHash: valid[0].hash }))[0].status).toBe('invalid');
  });

  it('getStoredTxHashes returns only the hashes that are stored', async () => {
    await ingestProviderEvents([toEvent(valid[0])], store);
    const found = await store.getStoredTxHashes([valid[0].hash, 'f'.repeat(64)]);
    expect([...found]).toEqual([valid[0].hash]);
    expect((await store.getStoredTxHashes([])).size).toBe(0);
  });

  it('getMaxNonce counts valid registrations only', async () => {
    const tx = valid[0];
    const scope = (tx.metadatum_json as any)['1']['1'][1];
    expect(await store.getMaxNonce(scope.replace(/^0x/, ''))).toBeUndefined();
    await ingestProviderEvents([toEvent(tx)], store);
    const nonce = (tx.metadatum_json as any)['1']['4'];
    expect(await store.getMaxNonce(scope.replace(/^0x/, ''))).toBe(nonce);
  });

  it('stores a null-metadata item as unparsed', async () => {
    const [res] = await ingestProviderEvents([{ ...event('a'.repeat(64), null, 1), metadataUnavailable: true }], store);
    expect(res.record.status).toBe('unparsed');
    const [row] = await store.getCertificates({ txHash: 'a'.repeat(64) });
    expect(row.status).toBe('unparsed');
    expect(row.rawPayload).toBeNull();
    expect(row.validationErrors).toEqual(['metadata has no JSON rendering (the provider returned null)']);
  });

  it('stores the deepest-nesting registration as invalid with a marker instead of failing the write', async () => {
    const [res] = await ingestProviderEvents([event('b'.repeat(64), deepest.payload, 2), toEvent(valid[1])], store);
    expect(res.record.status).toBe('invalid');
    const [row] = await store.getCertificates({ txHash: 'b'.repeat(64) });
    expect(row.status).toBe('invalid');
    expect(row.rawPayload).toEqual({ unserialisable: true });
    expect(row.validationErrors?.some((e) => e.startsWith('payload could not be serialised: '))).toBe(true);
    expect((await store.getCertificates({ txHash: valid[1].hash }))[0].status).toBe('valid');
  });

  it('propagates a database failure', async () => {
    const down = new PgCertificateStore();
    await down.close();
    await expect(ingestProviderEvents([toEvent(valid[0])], down)).rejects.toThrow();
  });
});
