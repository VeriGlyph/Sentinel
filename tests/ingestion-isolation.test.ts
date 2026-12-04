import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { ingestProviderEvents } from '../src/services/certificate-ingestion';
import { ProviderEvent } from '../src/providers/provider';
import { CertificateRecord, SerialisedRecord } from '../src/models/certificate';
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

  it('stores a registration with 5000 levels of nesting in its CIP details (key 6) as invalid and keeps going', async () => {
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

/** Writes only the JSON text ingestion hands over, as PgCertificateStore does, and never stringifies a payload itself. */
class SerialisingStore extends InMemoryCertificateStore {
  async upsertCertificate(record: CertificateRecord, serialised?: SerialisedRecord): Promise<void> {
    if (!serialised) throw new Error('ingestion handed the store no serialised text');
    expect(typeof serialised.rawPayload).toBe('string');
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
    expect(bad.validationErrors?.some((e) => /^payload could not be stored: payload is nested deeper than 1000 levels/.test(e))).toBe(true);
  });

  it('still propagates a failing write of a serialisable record', async () => {
    const store = new SerialisingStore();
    store.upsertCertificate = async () => {
      throw new Error('connection terminated');
    };
    await expect(ingestProviderEvents([toEvent(good[0])], store)).rejects.toThrow('connection terminated');
  });
});

const reg = (scope: unknown, nonce: unknown = 1) => ({ 867: { 0: 1, 1: { 1: scope, 2: [], 3: [0], 4: nonce }, 2: [] } });
const withNonce = (nonce: unknown) => {
  const payload = JSON.parse(JSON.stringify(good[0].metadatum_json));
  payload['1']['4'] = nonce;
  return { 867: payload };
};

describe('input that used to throw outside the isolation', () => {
  it.each([
    ['a policy id that is too short', reg([0, 'abcd'])],
    ['a numeric policy id', reg([0, 5])],
    ['a null policy id', reg([0, null])],
    ['a pool id that is too short', { 867: { 0: 2, 1: { 1: [1, 'abcd'], 2: [], 3: [0], 4: 1 }, 2: [] } }],
  ])('stores %s as invalid and carries on', async (_name, payload) => {
    const store = new InMemoryCertificateStore();
    const results = await ingestProviderEvents([event('bad', payload, 1), toEvent(good[1])], store);
    expect(results[0].record.status).toBe('invalid');
    expect(results[0].record.validationErrors?.every((e) => typeof e === 'string')).toBe(true);
    expect(results[1].record.status).toBe(good[1].pinned_status);
  });
});

describe('values the database cannot hold', () => {
  const unstorable = (store: InMemoryCertificateStore) => store.getCertificates();

  it.each([
    ['2^64-1', JSON.parse('18446744073709551615')],
    ['2^63', 2 ** 63],
    ['1e21', 1e21],
    ['1.5', 1.5],
  ])('stores a nonce of %s as invalid with a null nonce', async (_name, nonce) => {
    const store = new InMemoryCertificateStore();
    const [res] = await ingestProviderEvents([event('n', withNonce(nonce), 1)], store);
    expect(res.record.status).toBe('invalid');
    expect(res.record.nonce).toBeUndefined();
    expect(res.record.validationErrors?.some((e) => /nonce exceeds what Sentinel can store.*not a rule of the standard/.test(e))).toBe(true);
    expect(await unstorable(store)).toHaveLength(1);
  });

  it('stores a NUL character in a payload with the marker, and escapes it in error text', async () => {
    const store = new InMemoryCertificateStore();
    const withNul = { 867: { junk: 'x\u0000y' } };
    const [res] = await ingestProviderEvents([event('z', withNul, 1)], store);
    expect(res.record.status).toBe('invalid');
    expect(res.record.rawPayload).toEqual({ unserialisable: true });
    expect(res.record.validationErrors?.join('')).toContain('NUL');
    for (const e of res.record.validationErrors ?? []) expect(e).not.toContain('\u0000');
    const unsupported = reg([9, 'x\u0000']);
    const [res2] = await ingestProviderEvents([event('u', unsupported, 2)], store);
    for (const e of res2.record.validationErrors ?? []) expect(e).not.toContain('\u0000');
  });

  it('does not mistake an escaped backslash followed by u0000 for a NUL', async () => {
    const store = new InMemoryCertificateStore();
    const [res] = await ingestProviderEvents([event('b', { 867: { junk: '\\u0000' } }, 1)], store);
    expect(res.record.rawPayload).not.toEqual({ unserialisable: true });
  });

  it('writes the record again as invalid with the marker when the database reports a data exception', async () => {
    class Rejecting extends InMemoryCertificateStore {
      calls: CertificateRecord[] = [];
      constructor(private readonly failures: unknown[]) {
        super();
      }
      async upsertCertificate(record: CertificateRecord) {
        this.calls.push(record);
        const failure = this.failures.shift();
        if (failure) throw failure;
        return super.upsertCertificate(record);
      }
    }
    const sql = 'insert into "certificates" ("id", "raw_payload") values ($1, $2) on conflict ("id") do update set "id" = $3';
    const code22 = Object.assign(new Error(`${sql} - invalid input syntax for type bigint`), { code: '22P02' });
    const store = new Rejecting([code22]);
    const [res] = await ingestProviderEvents([toEvent(good[0])], store);
    expect(store.calls).toHaveLength(2);
    expect(res.record.status).toBe('invalid');
    expect(res.record.rawPayload).toEqual({ unserialisable: true });
    expect(res.record.nonce).toBeUndefined();
    expect(res.record.validationErrors?.at(-1)).toBe('storage rejected: SQLSTATE 22P02: invalid input syntax for type bigint');
    expect(res.record.validationErrors?.join(' ')).not.toContain('insert into');

    const otherRange = new Rejecting([new RangeError('Invalid array length')]);
    await expect(ingestProviderEvents([toEvent(good[1])], otherRange)).rejects.toThrow('Invalid array length');
    const rangeStore = new Rejecting([new RangeError('Maximum call stack size exceeded')]);
    const [res2] = await ingestProviderEvents([toEvent(good[1])], rangeStore);
    expect(res2.record.status).toBe('invalid');

    const twice = new Rejecting([code22, code22]);
    await expect(ingestProviderEvents([toEvent(good[0])], twice)).rejects.toThrow('invalid input syntax');

    const outage = new Rejecting([Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })]);
    await expect(ingestProviderEvents([toEvent(good[0])], outage)).rejects.toThrow('connection refused');
    const classOther = new Rejecting([Object.assign(new Error('deadlock'), { code: '40P01' })]);
    await expect(ingestProviderEvents([toEvent(good[0])], classOther)).rejects.toThrow('deadlock');
  });

  it('keeps no gap in the nesting depths that used to slip past the guard', async () => {
    const nested = (n: number) => {
      let d: unknown = 1;
      for (let i = 0; i < n; i++) d = [d];
      return d;
    };
    const store = new SerialisingStore();
    for (let n = 4200; n <= 4470; n += 15) {
      const [res] = await ingestProviderEvents([event(n.toString(16).padStart(64, 'd'), { 867: { junk: nested(n) } }, 1)], store);
      expect(res.record.status).toBe('invalid');
    }
    for (const n of [999, 1000]) {
      const [res] = await ingestProviderEvents([event(`e${n}`, { 867: { junk: nested(n - 2) } }, 1)], store);
      expect(res.record.validationErrors?.some((e) => e.startsWith('payload could not be stored'))).toBe(false);
    }
  });
});
