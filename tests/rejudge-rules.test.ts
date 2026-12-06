import { AddressInfo } from 'net';
import express from 'express';
import cbor from 'cbor';
import knexFactory from 'knex';
import nacl from 'tweetnacl';
import { getHash, normalizeForSignature } from '../src/lib/cip88';
import { hexToBytes } from '../src/lib/hex';
import { CertificateRecord, CertificateStatus } from '../src/models/certificate';
import { ProviderEvent } from '../src/providers/provider';
import { certificatesRouter } from '../src/routes/certificates';
import { ingestProviderEvents, UNSERIALISABLE_PAYLOAD } from '../src/services/certificate-ingestion';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { PgCertificateStore } from '../src/services/db';
import { RULES_VERSION, rejudgeIfRulesChanged } from '../src/services/rejudge';
import { Follower } from '../src/services/follower';
import { h, Member, poolId, poolPayload } from './helpers/fake-member';

// Judging stored verdicts again when the rules version rises, against an in-memory store and, when
// TEST_DATABASE_URL is set (as in pg-store.test.ts), against PostgreSQL.

const url = process.env.TEST_DATABASE_URL;
const databaseName = url ? new URL(url).pathname.replace(/^\//, '') : '';
if (url && !/test/i.test(databaseName)) {
  throw new Error(`TEST_DATABASE_URL names the database "${databaseName}"; the name must contain "test" because this suite drops its tables`);
}

type AnyStore = InMemoryCertificateStore | PgCertificateStore;

const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(67));
const keyHex = Buffer.from(kp.publicKey).toString('hex');
const scriptCbor = cbor.encode([0, Buffer.from(getHash(keyHex, 28), 'hex')]).toString('hex');
// One script per policy `n` (the key hash plus a time lock that differs), so that each policy id is the real script hash (CIP-88, 1. Scope).
const scriptFor = (n: number) => cbor.encode([1, [[0, Buffer.from(getHash(keyHex, 28), 'hex')], [4, n]]]).toString('hex');
const policy = (n: number) => getHash(`00${scriptFor(n)}`, 28);

/** A signed v1 registration for policy `n` with the given script field. */
function native(n: number, nonce: number, script: unknown = [`0x${scriptFor(n)}`]) {
  const x: any = { 1: { 1: [0, `0x${policy(n)}`, script], 2: [], 3: [0], 4: nonce }, 2: [[`0x${keyHex}`, '']] };
  x[2][0][1] = `0x${Buffer.from(nacl.sign.detached(hexToBytes(normalizeForSignature(x[1], false)), kp.secretKey)).toString('hex')}`;
  return x;
}

/** `blockIndex` null means the row is stored without one. */
const event = (n: number, payload: unknown, height = n * 10, blockIndex: number | null = 0): ProviderEvent => ({
  txHash: h(n),
  blockHeight: height,
  slot: height * 20,
  blockIndex: blockIndex ?? undefined,
  provider: 'fake',
  metadataKey: 867,
  payload,
  observedAt: '2026-01-01T00:00:00.000Z',
});

/** Stores a row as the rules before this version would have left it. */
async function seed(
  store: AnyStore,
  e: ProviderEvent,
  old: { status: CertificateStatus; scopeId?: string; scopeType?: string; nonce?: number; errors?: string[]; rawPayload?: unknown }
) {
  const record: CertificateRecord = {
    id: `${e.txHash}-867`,
    txHash: e.txHash,
    blockHeight: e.blockHeight,
    slot: e.slot,
    blockIndex: e.blockIndex,
    provider: e.provider,
    metadataKey: 867,
    rawPayload: old.rawPayload === undefined ? e.payload : old.rawPayload,
    parsedPayload: old.status === 'valid' ? { signatureValid: true } : undefined,
    certificateType: old.scopeId ? 'cip-88' : 'unknown',
    status: old.status,
    validationErrors: old.errors,
    observedAt: e.observedAt,
    validatedAt: '2025-01-01T00:00:00.000Z',
    scopeType: old.scopeType ?? (old.scopeId ? 'policy' : undefined),
    scopeId: old.scopeId,
    nonce: old.nonce,
  };
  await store.upsertCertificate(record);
}

const statuses = async (store: AnyStore) => Object.fromEntries((await store.getCertificates()).map((r) => [r.txHash, r.status])) as Record<string, string>;
const row = async (store: AnyStore, n: number) => (await store.getCertificates({ txHash: h(n) }))[0];

function suite(name: string, makeStore: () => Promise<AnyStore>, cleanup: (store: AnyStore) => Promise<void>, describeFn: typeof describe) {
  describeFn(`re-judging stored verdicts (${name})`, () => {
    let store: AnyStore;
    const warn = jest.fn();
    const info = jest.fn();
    const log = { warn, info };

    beforeEach(async () => {
      store = await makeStore();
      warn.mockReset();
      info.mockReset();
    });
    afterEach(async () => {
      await cleanup(store);
    });

    it('flips rows the old rules judged differently and leaves the others alone', async () => {
      const bare = event(1, native(1, 1, `0x${scriptCbor}`));
      const twoElements = event(2, { ...native(2, 1), 1: { ...native(2, 1)[1], 1: [0, `0x${policy(2)}`] } });
      const good = event(3, native(3, 1));
      const pool = event(4, poolPayload(1));
      await seed(store, bare, { status: 'unparsed', scopeId: policy(1), nonce: 1, errors: ['native script body unavailable for policy verification'] });
      await seed(store, twoElements, { status: 'unparsed', scopeId: policy(2), nonce: 1, errors: ['native script body unavailable for policy verification'] });
      await ingestProviderEvents([good, pool], store);
      const goodBefore = await row(store, 3);
      const poolBefore = await row(store, 4);

      const report = await rejudgeIfRulesChanged(store, { log });

      expect(report).toMatchObject({ skipped: false, failures: [], recordedVersion: RULES_VERSION });
      expect(await statuses(store)).toEqual({ [h(1)]: 'invalid', [h(2)]: 'invalid', [h(3)]: 'valid', [h(4)]: 'valid' });
      expect((await row(store, 1)).validationErrors).toEqual([expect.stringContaining('not a single byte string')]);
      expect((await row(store, 2)).scopeId).toBe(policy(2)); // the two element scope still names its policy
      expect(report.changed).toEqual(expect.arrayContaining([{ txHash: h(1), from: 'unparsed', to: 'invalid' }, { txHash: h(2), from: 'unparsed', to: 'invalid' }]));
      expect(report.changed).toHaveLength(2);
      // The others carry the same verdict and content, judged again.
      const same = (a: CertificateRecord, b: CertificateRecord) => expect({ ...b, validatedAt: undefined }).toEqual({ ...a, validatedAt: undefined });
      same(goodBefore, await row(store, 3));
      same(poolBefore, await row(store, 4));
      expect(warn).toHaveBeenCalledWith('a stored verdict changed under the new validation rules', { txHash: h(1), from: 'unparsed', to: 'invalid' });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(await store.getRulesVersion()).toBe(RULES_VERSION);
    });

    it('judges a later registration of a scope against the corrected earlier verdict', async () => {
      // Under the old rules the bare script was accepted and its nonce 5 blocked the later registration with nonce 3.
      const first = event(1, native(1, 5, `0x${scriptCbor}`), 10);
      const second = event(2, native(1, 3), 20);
      await seed(store, first, { status: 'valid', scopeId: policy(1), nonce: 5 });
      await seed(store, second, { status: 'invalid', scopeId: policy(1), nonce: 3, errors: ['nonce 3 not greater than existing max 5'] });

      const report = await rejudgeIfRulesChanged(store, { log });

      expect(await statuses(store)).toEqual({ [h(1)]: 'invalid', [h(2)]: 'valid' });
      expect(report.changed).toHaveLength(2);
      expect((await store.getLatestCertificate(policy(1), undefined, "policy"))?.txHash).toBe(h(2));
    });

    it('orders the rows of a scope by block height and index, not by the order they were stored in', async () => {
      const a = event(1, native(1, 2), 30, 0);
      const b = event(2, native(1, 1), 10, 0);
      await seed(store, a, { status: 'valid', scopeId: policy(1), nonce: 2 });
      await seed(store, b, { status: 'invalid', scopeId: policy(1), nonce: 1, errors: ['nonce 1 not greater than existing max 2'] });
      await rejudgeIfRulesChanged(store, { log });
      // b came first on chain, so a (nonce 2) is the later and higher one; both are valid.
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid' });
    });

    it('does nothing at a second start', async () => {
      await seed(store, event(1, native(1, 1, `0x${scriptCbor}`)), { status: 'valid', scopeId: policy(1), nonce: 1 });
      await rejudgeIfRulesChanged(store, { log });
      const after = await row(store, 1);
      warn.mockReset();
      info.mockReset();
      const again = await rejudgeIfRulesChanged(store, { log });
      expect(again).toMatchObject({ skipped: true, scopes: 0, rows: 0, changed: [] });
      expect(await row(store, 1)).toEqual(after);
      expect(warn).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    });

    it('records nothing when a scope fails, judges the others, and tries the failed scope at the next start', async () => {
      await seed(store, event(1, native(1, 1, `0x${scriptCbor}`)), { status: 'valid', scopeId: policy(1), nonce: 1 });
      await seed(store, event(2, native(2, 1, `0x${scriptCbor}`)), { status: 'valid', scopeId: policy(2), nonce: 1 });
      await seed(store, event(3, native(3, 1, `0x${scriptCbor}`)), { status: 'valid', scopeId: policy(3), nonce: 1 });
      const proto = Object.getPrototypeOf(store);
      const original = proto.upsertCertificate;
      const spy = jest.spyOn(proto, 'upsertCertificate').mockImplementation(async function (this: unknown, record: any, serialised: any) {
        if (record.txHash === h(2)) throw new Error('store down');
        return original.call(this, record, serialised);
      });
      let report;
      try {
        report = await rejudgeIfRulesChanged(store, { log });
      } finally {
        spy.mockRestore();
      }
      expect(report.failures).toEqual([{ scopeId: policy(2), error: 'store down' }]);
      expect(report.recordedVersion).toBe(0);
      expect(await store.getRulesVersion()).toBe(0);
      expect(await statuses(store)).toEqual({ [h(1)]: 'invalid', [h(2)]: 'valid', [h(3)]: 'invalid' }); // the failed scope is as it was
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not judge a scope again/), expect.objectContaining({ scopeId: policy(2), error: 'store down' }));

      const next = await rejudgeIfRulesChanged(store, { log });
      expect(next.failures).toEqual([]);
      expect(await store.getRulesVersion()).toBe(RULES_VERSION);
      expect(await statuses(store)).toEqual({ [h(1)]: 'invalid', [h(2)]: 'invalid', [h(3)]: 'invalid' });
    });

    it('leaves a row with no stored payload, a null payload and a rolled back row as they were', async () => {
      const marked = event(1, native(1, 1));
      const nullPayload = event(2, null);
      const rolledBack = event(3, native(1, 2, `0x${scriptCbor}`), 30);
      const live = event(4, native(1, 3), 40);
      await seed(store, marked, { status: 'invalid', scopeId: policy(1), rawPayload: UNSERIALISABLE_PAYLOAD, errors: ['payload could not be stored: x'] });
      await seed(store, nullPayload, { status: 'unparsed', rawPayload: null, errors: ['metadata has no JSON rendering (the provider returned null)'] });
      await seed(store, rolledBack, { status: 'rolled_back', scopeId: policy(1), nonce: 2, errors: ['transaction is no longer on chain (rolled back)'] });
      await seed(store, live, { status: 'valid', scopeId: policy(1), nonce: 3 });
      const before = [await row(store, 1), await row(store, 2), await row(store, 3)];

      const report = await rejudgeIfRulesChanged(store, { log });

      expect([await row(store, 1), await row(store, 2), await row(store, 3)]).toEqual(before);
      expect((await row(store, 4)).status).toBe('valid');
      expect(report.changed).toEqual([]);
    });

    it('lets a row that had no scope join the one its payload names', async () => {
      const e = event(1, native(1, 1));
      await seed(store, e, { status: 'invalid', errors: ['schema: something the old rules said'] });
      const report = await rejudgeIfRulesChanged(store, { log });
      const r = await row(store, 1);
      expect(r.status).toBe('valid');
      expect(r.scopeId).toBe(policy(1));
      expect(report.changed).toEqual([{ txHash: h(1), from: 'invalid', to: 'valid' }]);
      expect(await store.getCertificates()).toHaveLength(1);
    });

    it('keeps the position, provider and first observation of a row it judges again', async () => {
      const e = { ...event(1, native(1, 1, `0x${scriptCbor}`), 77, 3), provider: 'koios', observedAt: '2025-05-05T05:05:05.000Z' };
      await seed(store, e, { status: 'valid', scopeId: policy(1), nonce: 1 });
      await rejudgeIfRulesChanged(store, { log });
      expect(await row(store, 1)).toMatchObject({ blockHeight: 77, slot: 77 * 20, blockIndex: 3, provider: 'koios', observedAt: '2025-05-05T05:05:05.000Z', status: 'invalid' });
    });

    describe('where registrations of one scope share a block and their indexes are not stored', () => {
      // On chain h(2) (nonce 1) comes before h(1) (nonce 2), the opposite of their hash order.
      const seedShared = async () => {
        await seed(store, event(2, native(1, 1), 10, null), { status: 'valid', scopeId: policy(1), nonce: 1 });
        await seed(store, event(1, native(1, 2), 10, null), { status: 'valid', scopeId: policy(1), nonce: 2 });
      };
      const positions = (indexes: Record<string, number>) => async (hash: string) => {
        if (!(hash in indexes)) throw new Error('lookup failed');
        return { txHash: hash, blockHeight: 10, slot: 200, blockIndex: indexes[hash] };
      };

      it('asks for the indexes and orders by them, so no verdict changes', async () => {
        await seedShared();
        const lookup = jest.fn(positions({ [h(2)]: 0, [h(1)]: 1 }));
        const report = await rejudgeIfRulesChanged(store, { log, lookup });
        expect(report).toMatchObject({ failures: [], undecided: [], changed: [], recordedVersion: RULES_VERSION });
        expect(lookup).toHaveBeenCalled();
        expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid' });
        expect((await row(store, 2)).blockIndex).toBe(0);
        expect((await row(store, 1)).blockIndex).toBe(1);
      });

      it('skips the scope when the lookup fails, keeps its verdicts, and records nothing', async () => {
        await seedShared();
        await seed(store, event(3, native(2, 1, `0x${scriptCbor}`)), { status: 'valid', scopeId: policy(2), nonce: 1 });
        const report = await rejudgeIfRulesChanged(store, { log, lookup: positions({}) });
        expect(report.undecided).toEqual([policy(1)]);
        expect(report.recordedVersion).toBe(0);
        expect(await store.getRulesVersion()).toBe(0);
        // The undecided scope is as it was; another scope was judged.
        expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid', [h(3)]: 'invalid' });
        expect((await row(store, 1)).blockIndex).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/order of registrations inside a block/), expect.objectContaining({ scopeId: policy(1) }));

        // Tried again with a working lookup: the scope is judged and the version recorded.
        const again = await rejudgeIfRulesChanged(store, { log, lookup: positions({ [h(2)]: 0, [h(1)]: 1 }) });
        expect(again).toMatchObject({ undecided: [], failures: [], recordedVersion: RULES_VERSION });
        expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid', [h(3)]: 'invalid' });
      });

      it('skips the scope when there is no lookup at all', async () => {
        await seedShared();
        const report = await rejudgeIfRulesChanged(store, { log });
        expect(report.undecided).toEqual([policy(1)]);
        expect(await store.getRulesVersion()).toBe(0);
        expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid' });
      });

      it('needs no lookup for a block whose rows are alone in their scope or have their indexes', async () => {
        await seed(store, event(1, native(1, 1), 10, null), { status: 'valid', scopeId: policy(1), nonce: 1 });
        await seed(store, event(2, native(2, 1), 10, null), { status: 'valid', scopeId: policy(2), nonce: 1 });
        await seed(store, event(3, native(3, 1), 20, 0), { status: 'valid', scopeId: policy(3), nonce: 1 });
        await seed(store, event(4, native(3, 2), 20, 1), { status: 'valid', scopeId: policy(3), nonce: 2 });
        const report = await rejudgeIfRulesChanged(store, { log });
        expect(report).toMatchObject({ undecided: [], failures: [], recordedVersion: RULES_VERSION });
      });
    });

    it('logs rows whose scope or errors change without a status change at info level and counts them', async () => {
      // Under the old rules a two element scope was judged by its witness and the row kept no errors of the new kind.
      const e = event(1, { ...native(2, 1), 1: { ...native(2, 1)[1], 1: [0, `0x${policy(2)}`] } });
      await seed(store, e, { status: 'invalid', scopeId: policy(2), errors: ['witness missing public key or signature'] });
      const report = await rejudgeIfRulesChanged(store, { log });
      expect(report.changed).toEqual([]);
      expect(report.altered).toEqual([
        { txHash: h(1), scopeFrom: policy(2), scopeTo: policy(2), errorsFrom: ['witness missing public key or signature'], errorsTo: [expect.stringContaining('exactly three elements')] },
      ]);
      expect(warn).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(expect.stringMatching(/changed its scope or errors/), expect.objectContaining({ txHash: h(1) }));
      expect(info).toHaveBeenCalledWith(expect.stringMatching(/judged again/), expect.objectContaining({ altered: 1, changed: 0 }));
    });

    it('records the code\'s version, with a warning and no judging, when the stored one is higher', async () => {
      await seed(store, event(1, native(1, 1, `0x${scriptCbor}`)), { status: 'valid', scopeId: policy(1), nonce: 1 });
      await store.setRulesVersion(RULES_VERSION + 4);
      const report = await rejudgeIfRulesChanged(store, { log });
      expect(report).toMatchObject({ skipped: true, scopes: 0, rows: 0, recordedVersion: RULES_VERSION });
      expect(await store.getRulesVersion()).toBe(RULES_VERSION);
      expect((await row(store, 1)).status).toBe('valid'); // what the older code judged is not touched
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/newer validation rules/), expect.objectContaining({ storedVersion: RULES_VERSION + 4 }));
      // A later upgrade judges it.
      const upgraded = await rejudgeIfRulesChanged(store, { log, version: RULES_VERSION + 1 });
      expect(upgraded.skipped).toBe(false);
      expect((await row(store, 1)).status).toBe('invalid');
    });

    it('does not let /certificates/latest serve a verdict from before the re-judge', async () => {
      await seed(store, event(1, native(1, 1, `0x${scriptCbor}`)), { status: 'valid', scopeId: policy(1), nonce: 1 });
      const app = express();
      app.use('/certificates', certificatesRouter(store));
      const server = app.listen(0);
      try {
        const get = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/certificates/latest?scope=policy&id=${policy(1)}`);
        expect((await get()).status).toBe(200);
        expect(((await (await get()).json()) as any).cached).toBe(true);
        await rejudgeIfRulesChanged(store, { log });
        expect((await get()).status).toBe(404);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('does nothing on an empty store but records the version', async () => {
      const report = await rejudgeIfRulesChanged(store, { log });
      expect(report).toMatchObject({ skipped: false, scopes: 0, rows: 0, failures: [], recordedVersion: RULES_VERSION });
      expect(await store.getRulesVersion()).toBe(RULES_VERSION);
    });

    it('keeps an unrelated pool scope valid and its Calidus key served', async () => {
      await ingestProviderEvents([event(1, poolPayload(1))], store);
      await rejudgeIfRulesChanged(store, { log });
      expect((await store.getLatestCertificate(poolId, undefined, "pool"))?.txHash).toBe(h(1));
    });
  });
}

suite('in memory', async () => new InMemoryCertificateStore(), async () => undefined, describe);

const admin = url ? knexFactory({ client: 'pg', connection: url, migrations: { directory: './migrations', extension: 'ts' } }) : undefined;
const describeWithDb = url ? describe : describe.skip;

describeWithDb('PostgreSQL rules version', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    await admin!.migrate.rollback(undefined, true);
    await admin!.migrate.latest();
  });
  it('migrates up, down and up again cleanly, and the stored version survives a store restart', async () => {
    expect(await admin!.schema.hasTable('sentinel_state')).toBe(true);
    await admin!.migrate.down();
    expect(await admin!.schema.hasTable('sentinel_state')).toBe(false);
    expect(await admin!.schema.hasTable('certificates')).toBe(true);
    await admin!.migrate.latest();
    expect(await admin!.schema.hasTable('sentinel_state')).toBe(true);
    const a = new PgCertificateStore();
    expect(await a.getRulesVersion()).toBe(0);
    await a.setRulesVersion(1);
    await a.setRulesVersion(2);
    await a.close();
    const b = new PgCertificateStore();
    expect(await b.getRulesVersion()).toBe(2);
    await b.close();
  });
});

afterAll(async () => {
  await admin?.destroy();
});

suite(
  'PostgreSQL',
  async () => {
    process.env.DATABASE_URL = url;
    await admin!.migrate.latest();
    await admin!('certificates').del();
    await admin!('sentinel_state').del();
    return new PgCertificateStore();
  },
  async (store) => (store as PgCertificateStore).close(),
  describeWithDb
);

describe('retrying the re-judge on the rollback check schedule', () => {
  const run = async (retry: () => Promise<boolean>) => {
    let clock = 0;
    const member = new Member('koios', [{ hash: h(1), height: 10, slot: 200, index: 0, payload: { junk: 1 } }], 10, () => clock);
    const store = new InMemoryCertificateStore();
    await store.upsertCertificate({ id: 'x-867', txHash: 'x', blockHeight: 10, slot: 200, provider: 'koios', metadataKey: 867, rawPayload: { junk: 1 }, status: 'invalid', observedAt: 'o' } as any);
    const follower = new Follower(member, store, { reconcileIntervalMs: 0, rollbackCheckIntervalMs: 1000, now: () => clock, retryRejudge: retry, warn: () => undefined, log: () => undefined });
    return { follower, tick: async (ms: number) => { clock += ms; await follower.step(); } };
  };

  it('tries again at each rollback check, not at each poll, until it reports done', async () => {
    const retry = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { follower, tick } = await run(retry);
    await follower.step(); // starts the follower; no check yet
    expect(retry).not.toHaveBeenCalled();
    await tick(2000); // a check is due
    expect(retry).toHaveBeenCalledTimes(1);
    await tick(10); // a poll with no check due
    expect(retry).toHaveBeenCalledTimes(1);
    await tick(2000);
    expect(retry).toHaveBeenCalledTimes(2);
    await tick(2000);
    await tick(2000);
    expect(retry).toHaveBeenCalledTimes(2); // done, so never again
  });

  it('keeps trying after a failure', async () => {
    const retry = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(true);
    const { follower, tick } = await run(retry);
    await follower.step();
    await tick(2000);
    await tick(2000);
    expect(retry).toHaveBeenCalledTimes(2);
  });
});
