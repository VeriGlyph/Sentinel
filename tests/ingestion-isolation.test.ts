import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { ingestProviderEvents } from '../src/services/certificate-ingestion';
import { ProviderEvent } from '../src/providers/provider';
import { CertificateRecord } from '../src/models/certificate';
import { CorpusFile, toEvent } from './helpers/registration-corpus';

const preprod = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/registrations/preprod.json'), 'utf8')) as CorpusFile;

// Two valid registrations for different policies, so neither trips the other's nonce check.
const good = (() => {
  const seen = new Set<string>();
  const picked = [];
  for (const tx of preprod.txs.filter((t) => t.pinned_status === 'valid' && t.metadatum_json)) {
    const scope = (tx.metadatum_json as any)['1']['1'][1];
    if (seen.has(scope)) continue;
    seen.add(scope);
    picked.push(tx);
    if (picked.length === 2) break;
  }
  return picked;
})();

const dir = path.join(__dirname, 'fixtures/cose-throwers');
const throwers = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as { caseId: string; payload: unknown });

const event = (txHash: string, payload: unknown, slot: number): ProviderEvent => ({
  txHash,
  blockHeight: slot,
  slot,
  provider: 'test',
  metadataKey: 867,
  payload,
  observedAt: '2026-01-01T00:00:00.000Z',
});

function deepScriptPayload() {
  const base = JSON.parse(JSON.stringify(good[0].metadatum_json));
  let deep: unknown = ['x'];
  for (let i = 0; i < 5000; i++) deep = [deep];
  base['1']['6'] = { '26': deep };
  return base;
}

describe('ingestProviderEvents isolates validation failures', () => {
  it('has the fixtures it needs', () => {
    expect(good).toHaveLength(2);
    expect(throwers.map((t) => t.caseId).sort()).toEqual(
      expect.arrayContaining([
        'cip88/witness-cose/protected-truncated-map',
        'cip88/witness-cose/signature-63-bytes',
        'cip88/witness-cose/sign1-as-map',
      ])
    );
  });

  it.each(throwers.map((t) => [t.caseId, t] as const))('stores %s as invalid between two good events', async (_id, thrower) => {
    const store = new InMemoryCertificateStore();
    const events = [
      toEvent(good[0]),
      event('thrower', thrower.payload, 5),
      toEvent(good[1]),
    ];
    const results = await ingestProviderEvents(events, store);
    expect(results).toHaveLength(3);
    const records = await store.getCertificates();
    const byTx = new Map(records.map((r) => [r.txHash, r]));
    expect(byTx.get(good[0].hash)?.status).toBe(good[0].pinned_status);
    expect(byTx.get(good[1].hash)?.status).toBe(good[1].pinned_status);
    const bad = byTx.get('thrower')!;
    expect(bad.status).toBe('invalid');
    expect(bad.validationErrors?.length).toBeGreaterThan(0);
    for (const e of bad.validationErrors!) expect(e).not.toBe('');
  });

  it('prefixes the exception message when verification throws', async () => {
    const store = new InMemoryCertificateStore();
    const cose = throwers.find((t) => t.caseId.endsWith('sign1-as-map'))!;
    const [res] = await ingestProviderEvents([event('t', cose.payload, 1)], store);
    expect(res.record.status).toBe('invalid');
    expect(res.record.validationErrors?.some((e) => e.startsWith('verification failed: '))).toBe(true);
  });

  it('stores a 5000-deep native script as invalid and keeps going', async () => {
    const store = new InMemoryCertificateStore();
    const results = await ingestProviderEvents(
      [event('deep', deepScriptPayload(), 1), toEvent(good[1])],
      store
    );
    expect(results[0].record.status).toBe('invalid');
    expect(results[0].record.validationErrors?.[0]).toMatch(/^verification failed: .*call stack/);
    expect(results[1].record.status).toBe(good[1].pinned_status);
  });

  it('still propagates a store failure so the page is retried', async () => {
    const store = new InMemoryCertificateStore();
    const failing = Object.assign(Object.create(store), {
      upsertCertificate: async () => {
        throw new Error('database down');
      },
    });
    await expect(ingestProviderEvents([toEvent(good[0])], failing)).rejects.toThrow('database down');
    const brokenLookup = Object.assign(Object.create(store), {
      getMaxNonce: async () => {
        throw new Error('connection reset');
      },
    });
    await expect(ingestProviderEvents([toEvent(good[0])], brokenLookup)).rejects.toThrow('connection reset');
  });

  it('records an event with no JSON rendering as unparsed', async () => {
    const store = new InMemoryCertificateStore();
    const [res] = await ingestProviderEvents([{ ...event('nul', null, 1), metadataUnavailable: true }], store);
    expect(res.record.status).toBe('unparsed');
    expect(res.record.validationErrors).toEqual(['metadata has no JSON rendering (the provider returned null)']);
    expect(res.record.rawPayload).toBeNull();
  });
});

/** Serialises the payloads the way PgCertificateStore.upsertCertificate does, then keeps the record. */
class SerialisingStore extends InMemoryCertificateStore {
  async upsertCertificate(record: CertificateRecord): Promise<void> {
    const json = (val: unknown) => (val === undefined ? null : JSON.stringify(val));
    json(record.rawPayload);
    json(record.parsedPayload);
    json(record.validationErrors);
    return super.upsertCertificate(record);
  }
}

describe('payloads that cannot be serialised', () => {
  const deepest = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/deepest-nesting.json'), 'utf8')) as {
    caseId: string;
    payload: unknown;
  };

  it('uses a case from the suite', () => {
    expect(deepest.caseId).toBe('cip88/base/v1-native-deepest-nesting');
    expect(() => JSON.stringify(deepest.payload)).toThrow(RangeError);
  });

  it('stores the 15,962-deep registration as invalid with a marker, and the page continues', async () => {
    const store = new SerialisingStore();
    const results = await ingestProviderEvents(
      [toEvent(good[0]), event('deepest', deepest.payload, 7), toEvent(good[1])],
      store
    );
    expect(results).toHaveLength(3);
    const byTx = new Map((await store.getCertificates()).map((r) => [r.txHash, r]));
    expect(byTx.get(good[0].hash)?.status).toBe(good[0].pinned_status);
    expect(byTx.get(good[1].hash)?.status).toBe(good[1].pinned_status);
    const bad = byTx.get('deepest')!;
    expect(bad.status).toBe('invalid');
    expect(bad.rawPayload).toEqual({ unserialisable: true });
    expect(bad.parsedPayload).toBeUndefined();
    expect(bad.validationErrors?.some((e) => /^payload could not be serialised: .*call stack/.test(e))).toBe(true);
  });

  it('still propagates a failing write of a serialisable record', async () => {
    const store = new SerialisingStore();
    store.upsertCertificate = async () => {
      throw new Error('connection terminated');
    };
    await expect(ingestProviderEvents([toEvent(good[0])], store)).rejects.toThrow('connection terminated');
  });
});
