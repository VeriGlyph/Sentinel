import { AddressInfo } from 'net';
import express from 'express';
import knexFactory from 'knex';
import cbor from 'cbor';
import nacl from 'tweetnacl';
import { getHash, normalizeForSignature } from '../src/lib/cip88';
import { hexToBytes } from '../src/lib/hex';
import { LabelItem, ProviderClient, ProviderEvent, TxNotFoundError } from '../src/providers/provider';
import { ingestProviderEvents, UNSERIALISABLE_PAYLOAD } from '../src/services/certificate-ingestion';
import { applyScopeChange, ScriptUnavailableError } from '../src/services/rejudge';
import { certificatesRouter } from '../src/routes/certificates';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { PgCertificateStore } from '../src/services/db';
import { Follower, FollowerOptions } from '../src/services/follower';

// The sweep that takes rolled back registrations out of service, against an in-memory store and, when
// TEST_DATABASE_URL is set (as in pg-store.test.ts), against PostgreSQL.

const url = process.env.TEST_DATABASE_URL;
const databaseName = url ? new URL(url).pathname.replace(/^\//, '') : '';
if (url && !/test/i.test(databaseName)) {
  throw new Error(`TEST_DATABASE_URL names the database "${databaseName}"; the name must contain "test" because this suite drops its tables`);
}

const h = (i: number) => i.toString(16).padStart(64, '0');
const calidus = (n: number) => Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(n)).publicKey).toString('hex');

/** Cold keys of a few pools; pool 0 is the one most tests use. */
const pools = [0, 1, 2].map((n) => {
  const cold = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(50 + n));
  const coldHex = Buffer.from(cold.publicKey).toString('hex');
  return { cold, coldHex, poolId: getHash(coldHex, 28) };
});
const poolId = pools[0].poolId;

/** A signed CIP-151 pool registration whose Calidus key is `calidus(nonce)`. */
function poolPayload(nonce: number, pool = 0) {
  const p = pools[pool];
  const payload: any = {
    0: 2,
    1: { 1: [1, `0x${p.poolId}`], 2: [], 3: [0], 4: nonce, 7: `0x${calidus(nonce)}` },
    2: [[`0x${p.coldHex}`, '']],
  };
  const sig = nacl.sign.detached(hexToBytes(normalizeForSignature(payload[1], true)), p.cold.secretKey);
  payload[2][0][1] = `0x${Buffer.from(sig).toString('hex')}`;
  return payload;
}

interface Tx {
  hash: string;
  nonce: number;
  height: number;
  slot: number;
  /** Position in the block. */
  index: number;
  pool: number;
  /** Replaces the registration, for a transaction that is not a valid pool registration. */
  payload?: unknown;
  /** The provider answers a position lookup without a block index. */
  noIndex?: boolean;
}

/** A chain the tests edit: `chain` is the listing; `hidden` is left out of it; `gone` is also unknown to fetchTx. */
function fakeChain(pageSize = 2) {
  const chain: Tx[] = [];
  const hidden = new Set<string>();
  const gone = new Set<string>();
  const calls: string[] = [];
  const state = {
    listError: undefined as undefined | ((page: number, order: string) => boolean),
    cut: undefined as undefined | number,
    tip: undefined as undefined | { height: number; slot: number },
    tipError: false,
    lookupError: undefined as undefined | ((hash: string) => boolean),
    listStatus: undefined as undefined | number,
  };
  const visible = () =>
    chain.filter((t) => !hidden.has(t.hash) && !gone.has(t.hash)).sort((a, b) => a.height - b.height || a.index - b.index || (a.hash < b.hash ? -1 : 1));
  const provider: ProviderClient = {
    name: 'fake',
    getPageSize: () => pageSize,
    async getTip() {
      calls.push('tip');
      if (state.tipError) throw new Error('tip unavailable');
      const top = Math.max(0, ...chain.map((t) => t.height)) + 100;
      return state.tip ?? { height: top, slot: top * 20 };
    },
    async listPage(page, order, count): Promise<LabelItem[]> {
      calls.push(`${order}:${page}`);
      if (state.listError?.(page, order)) throw Object.assign(new Error('provider unavailable'), { status: state.listStatus });
      let all = visible();
      if (state.cut !== undefined) all = all.slice(-state.cut);
      if (order === 'desc') all = [...all].reverse();
      return all
        .slice((page - 1) * count, page * count)
        .map((t) => ({ txHash: t.hash, metadataKey: 867, payload: t.payload ?? poolPayload(t.nonce, t.pool), blockIndex: t.noIndex ? undefined : t.index }));
    },
    async fetchTx(hash) {
      calls.push(`tx:${hash.slice(-2)}`);
      if (state.lookupError?.(hash)) throw new Error('HTTP 500');
      const t = chain.find((c) => c.hash === hash);
      if (!t || gone.has(hash)) throw new TxNotFoundError(hash);
      return { txHash: hash, blockHeight: t.height, slot: t.slot, blockIndex: t.noIndex ? undefined : t.index };
    },
  };
  const add = (i: number, nonce: number, height: number, extra: Partial<Tx> = {}) => {
    const tx: Tx = { hash: h(i), nonce, height, slot: height * 20, index: 0, pool: 0, ...extra };
    chain.push(tx);
    return tx;
  };
  return { chain, hidden, gone, state, provider, add, calls };
}

type AnyStore = InMemoryCertificateStore | PgCertificateStore;

async function serve(store: AnyStore) {
  const app = express();
  app.use('/certificates', certificatesRouter(store));
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const get = (path: string) => fetch(`http://127.0.0.1:${port}/certificates${path}`);
  return {
    latest: async () => {
      const res = await get(`/latest?scope=pool&id=${poolId}`);
      return res.status === 404 ? undefined : ((await res.json()) as any).data;
    },
    byStatus: async (status: string) => ((await (await get(`?status=${status}`)).json()) as any).data as any[],
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const statuses = async (store: AnyStore) =>
  Object.fromEntries((await store.getCertificates()).map((r) => [r.txHash, r.status])) as Record<string, string>;

/** Rows stored before the block index existed. */
async function forgetIndexes(store: AnyStore) {
  for (const r of await store.getCertificates()) await store.upsertCertificate({ ...r, blockIndex: undefined });
}

function suite(name: string, makeStore: () => Promise<AnyStore>, cleanup: (store: AnyStore) => Promise<void>, describeFn: typeof describe) {
  describeFn(`rollback sweep (${name})`, () => {
    let store: AnyStore;
    let clock: number;
    let server: Awaited<ReturnType<typeof serve>>;
    const warn = jest.fn();

    beforeEach(async () => {
      store = await makeStore();
      clock = 0;
      warn.mockReset();
      server = await serve(store);
    });
    afterEach(async () => {
      await server.close();
      await cleanup(store);
    });

    async function start(chain: ReturnType<typeof fakeChain>, options: FollowerOptions = {}) {
      const follower = new Follower(chain.provider, store, { reconcileIntervalMs: 1000, rollbackCheckIntervalMs: 1000, rollbackConfirmMs: 1000, now: () => clock, warn, ...options });
      for (let i = 0; i < 10; i++) if ((await follower.step()).atTip) break;
      chain.calls.length = 0;
      return follower;
    }
    /** One check; a row is retired only by the second of two checks, so most tests settle with `sweep`. */
    const check = async (follower: Follower) => {
      clock += 2000;
      await follower.step();
    };
    const sweep = async (follower: Follower) => {
      await check(follower);
      await check(follower);
    };

    it('retires a registration that left the chain, and /certificates/latest serves the previous key', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      expect((await server.latest()).parsedPayload.calidusKey).toBe(`0x${calidus(2)}`); // and now sits in the 60 second cache

      c.gone.add(h(2));
      await sweep(follower);

      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'rolled_back' });
      const kept = (await store.getCertificates({ txHash: h(2) }))[0];
      expect(kept.rawPayload).toEqual(poolPayload(2));
      expect(kept.validationErrors?.join(' ')).toMatch(/no longer on chain/);
      const served = await server.latest();
      expect(served.nonce).toBe(1);
      expect(served.parsedPayload.calidusKey).toBe(`0x${calidus(1)}`);
      expect(await store.getMaxNonce(poolId)).toBe(1);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no longer on chain/), expect.anything());
      const listed = await server.byStatus('rolled_back');
      expect(listed.map((r) => r.txHash)).toEqual([h(2)]);
    });

    it('keeps a row the listing omitted when the provider still has its position', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.hidden.add(h(2));
      await sweep(follower);
      expect(c.calls).toEqual(expect.arrayContaining(['tip', 'desc:1', 'tx:02']));
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid' });
    });

    it('keeps a row when the position lookup fails with anything but not found', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.hidden.add(h(2));
      c.state.lookupError = (hash) => hash === h(2);
      await sweep(follower);
      expect(c.calls).toContain('tx:02');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not look up/), expect.objectContaining({ txHash: h(2) }));
      expect((await statuses(store))[h(2)]).toBe('valid');
    });

    it('judges a later registration again when the one that blocked it is retired', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      c.add(3, 2, 30); // rejected: its nonce does not exceed 2
      const follower = await start(c);
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid', [h(3)]: 'invalid' });

      c.gone.add(h(2));
      await sweep(follower);
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'rolled_back', [h(3)]: 'valid' });
      expect((await server.latest()).txHash).toBe(h(3));
    });

    it('judges a later registration the other way when a retired one is listed again', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      const b = c.add(2, 2, 20);
      c.add(3, 2, 30);
      const follower = await start(c);
      c.gone.add(h(2));
      await sweep(follower);
      expect((await statuses(store))[h(3)]).toBe('valid');

      c.gone.delete(h(2)); // back on chain, in a later block than before
      b.height = 25;
      b.slot = 500;
      await sweep(follower);
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid', [h(3)]: 'invalid' });
      const row = (await store.getCertificates({ txHash: h(2) }))[0];
      expect(row.blockHeight).toBe(25);
      expect(row.validationErrors ?? []).toEqual([]);
    });

    it('makes a retired registration valid again when the tip walk finds it listed', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      const b = c.add(2, 2, 20);
      const follower = await start(c);
      c.gone.add(h(2));
      await sweep(follower);
      c.gone.delete(h(2));
      b.height = 21;
      await follower.step(); // not a sweep: the newest page lists a hash that is not in service
      expect((await statuses(store))[h(2)]).toBe('valid');
      expect((await server.latest()).nonce).toBe(2);
      // observed_at and validated_at are strings on both stores, as the re-judge orders on them
      const row = (await store.getCertificates({ txHash: h(2) }))[0];
      expect(typeof row.observedAt).toBe('string');
      expect(typeof row.validatedAt).toBe('string');
    });

    it('updates the position of a row re-included in another block, without judging anything again when the order holds', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      const b = c.add(2, 2, 20);
      const follower = await start(c);
      const before = (await store.getCertificates({ txHash: h(2) }))[0];
      b.height = 22;
      b.slot = 440;
      await sweep(follower);
      const after = (await store.getCertificates({ txHash: h(2) }))[0];
      expect([after.blockHeight, after.slot, after.status]).toEqual([22, 440, 'valid']);
      expect(new Date(after.validatedAt!).getTime()).toBe(new Date(before.validatedAt!).getTime());
    });

    it('judges the scope again when a re-included registration changes the order', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const third = c.add(3, 3, 30);
      const follower = await start(c);
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid', [h(3)]: 'valid' });
      third.height = 15; // now ahead of nonce 2, which then no longer exceeds the highest valid nonce
      third.slot = 300;
      await sweep(follower);
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'invalid', [h(3)]: 'valid' });
      expect((await server.latest()).nonce).toBe(3);
    });

    it('retires nothing below the rollback window, even when the listing is cut short and the provider says not found', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 500);
      c.add(3, 3, 510);
      const follower = await start(c, { rollbackWindowBlocks: 100, sweepCount: 2 });
      c.gone.add(h(1));
      c.state.cut = 2;
      await sweep(follower);
      expect(c.calls).toContain('tip'); // the check ran
      expect(c.calls).toContain('desc:1');
      expect(c.calls).not.toContain('tx:01'); // and never asked about a row below the window
      expect((await statuses(store))[h(1)]).toBe('valid');
    });

    it('lists newest first only as deep as the window', async () => {
      const c = fakeChain();
      for (let i = 1; i <= 8; i++) c.add(i, i, 10 + i * 500);
      const follower = await start(c, { rollbackWindowBlocks: 600, sweepCount: 2, reconcileIntervalMs: 1000 });
      clock += 2000;
      c.calls.length = 0;
      await follower.step();
      const desc = c.calls.filter((x) => x.startsWith('desc:') && x !== 'desc:1' || x === 'desc:1');
      // the tip walk's probe and the check's pages: the check stops after the page that is wholly below the window
      expect(Math.max(...desc.map((x) => Number(x.split(':')[1])))).toBeLessThanOrEqual(3);
    });

    it('retires nothing when the listing is empty while rows are stored', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.gone.add(h(1));
      c.gone.add(h(2));
      await sweep(follower);
      expect(c.calls).toContain('tip');
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid' });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/listed no registrations/), expect.anything());
    });

    it('retires nothing when the listing is missing most stored rows, and warns about the cap', async () => {
      const c = fakeChain();
      for (let i = 1; i <= 5; i++) c.add(i, i, 10 * i);
      const follower = await start(c, { maxRollbackCandidates: 2 });
      for (let i = 1; i <= 4; i++) c.gone.add(h(i));
      await sweep(follower);
      expect(Object.values(await statuses(store))).toEqual(['valid', 'valid', 'valid', 'valid', 'valid']);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cap/), expect.objectContaining({ candidates: 4, cap: 2 }));
    });

    it('retires nothing until the provider tip is 10 blocks and 900 slots past the row', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.gone.add(h(2));
      c.state.tip = { height: 25, slot: 5000 }; // too few blocks
      await sweep(follower);
      expect((await statuses(store))[h(2)]).toBe('valid');
      c.state.tip = { height: 500, slot: 400 + 899 }; // too few slots
      await sweep(follower);
      expect((await statuses(store))[h(2)]).toBe('valid');
      c.state.tip = { height: 500, slot: 400 + 900 };
      await sweep(follower);
      expect((await statuses(store))[h(2)]).toBe('rolled_back');
    });

    it('retires nothing when the tip cannot be read', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.gone.add(h(2));
      c.state.tipError = true;
      await sweep(follower);
      expect((await statuses(store))[h(2)]).toBe('valid');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/rollback check failed/), expect.anything());
    });

    it('retires nothing when lookups of listed rows do not work', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.gone.add(h(2));
      c.state.lookupError = (hash) => hash !== h(2);
      await sweep(follower);
      expect(c.calls).toContain('tip'); // the check ran
      expect((await statuses(store))[h(2)]).toBe('valid');
    });

    it('retires nothing when the listing fails part way, and everything once it works', async () => {
      const c = fakeChain();
      for (let i = 1; i <= 5; i++) c.add(i, i, 10 * i);
      const follower = await start(c, { sweepCount: 2 });
      c.gone.add(h(5));
      c.state.listError = (page) => page === 3;
      await sweep(follower); // the failed check is logged, not thrown
      expect((await statuses(store))[h(5)]).toBe('valid');
      c.state.listError = undefined;
      await sweep(follower);
      expect((await statuses(store))[h(5)]).toBe('rolled_back');
    });

    it('runs the rollback check although the tip walk fails', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.gone.add(h(2));
      c.state.listError = (_page, order) => order === 'desc' && c.calls.filter((x) => x.startsWith('desc:')).length % 2 === 1; // only the tip probe
      clock += 2000;
      await expect(follower.step()).rejects.toThrow('provider unavailable'); // first sighting
      expect(c.calls).toContain('tip');
      clock += 2000;
      await expect(follower.step()).rejects.toThrow('provider unavailable'); // and the second retires it
      expect((await statuses(store))[h(2)]).toBe('rolled_back');
    });

    it('orders registrations of one block by their index in it, not by hash', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(0xf0, 2, 20, { index: 0 }); // first in the block, and the larger hash
      c.add(0x0a, 2, 20, { index: 1 }); // a replay of the nonce
      const follower = await start(c);
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(0xf0)]: 'valid', [h(0x0a)]: 'invalid' });
      c.gone.add(h(1));
      await sweep(follower);
      expect(await statuses(store)).toEqual({ [h(1)]: 'rolled_back', [h(0xf0)]: 'valid', [h(0x0a)]: 'invalid' });
      expect((await server.latest()).txHash).toBe(h(0xf0));
    });

    it('learns the index of rows stored without one before it orders a block', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(0xf0, 2, 20, { index: 0 });
      c.add(0x0a, 2, 20, { index: 1 });
      const follower = await start(c);
      await forgetIndexes(store);
      c.gone.add(h(1));
      await sweep(follower);
      expect(await statuses(store)).toEqual({ [h(1)]: 'rolled_back', [h(0xf0)]: 'valid', [h(0x0a)]: 'invalid' });
      const rows = await store.getCertificates();
      expect(Object.fromEntries(rows.map((r) => [r.txHash, r.blockIndex]))).toMatchObject({ [h(0xf0)]: 0, [h(0x0a)]: 1 });
    });

    it('fills in missing block indexes a few at a time', async () => {
      const c = fakeChain();
      for (let i = 1; i <= 3; i++) c.add(i, i, 10 * i, { index: i });
      const follower = await start(c);
      await forgetIndexes(store);
      await sweep(follower);
      const rows = await store.getCertificates();
      expect(rows.map((r) => r.blockIndex).sort()).toEqual([1, 2, 3]);
    });

    it('retires rows that belong to no scope, and fills in their block index', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 0, 20, { payload: { junk: true }, index: 4 });
      c.add(3, 0, 30, { payload: { junk: 3 } });
      const follower = await start(c);
      expect((await store.getCertificates({ txHash: h(2) }))[0].scopeId ?? undefined).toBeUndefined();
      await forgetIndexes(store);
      c.gone.add(h(3));
      await sweep(follower);
      const rows = await statuses(store);
      expect(rows[h(3)]).toBe('rolled_back');
      expect(rows[h(2)]).toBe('invalid');
      expect((await store.getCertificates({ txHash: h(2) }))[0].blockIndex).toBe(4);
    });

    it('leaves a row whose payload was never stored as it was while the scope around it is judged again', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      c.add(3, 3, 30);
      const follower = await start(c);
      const marked = (await store.getCertificates({ txHash: h(2) }))[0];
      await store.upsertCertificate({ ...marked, status: 'invalid', rawPayload: UNSERIALISABLE_PAYLOAD, parsedPayload: undefined, nonce: undefined });
      c.gone.add(h(1));
      await sweep(follower);
      expect(await statuses(store)).toEqual({ [h(1)]: 'rolled_back', [h(2)]: 'invalid', [h(3)]: 'valid' });
      expect((await store.getCertificates({ txHash: h(2) }))[0].rawPayload).toEqual(UNSERIALISABLE_PAYLOAD);
    });

    it('applies changes in other scopes when one scope fails', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      c.add(3, 1, 30, { pool: 1 });
      c.add(4, 2, 40, { pool: 1 });
      const follower = await start(c);
      const real = store.getScopeCertificates.bind(store);
      store.getScopeCertificates = async (scopeId: string) => {
        if (scopeId === poolId) throw new Error('scope failed');
        return real(scopeId);
      };
      c.gone.add(h(2));
      c.gone.add(h(4));
      await sweep(follower);
      store.getScopeCertificates = real;
      expect(await statuses(store)).toEqual({ [h(1)]: 'valid', [h(2)]: 'valid', [h(3)]: 'valid', [h(4)]: 'rolled_back' });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not apply/), expect.objectContaining({ scopeId: poolId }));
      await sweep(follower); // and the failed scope is retried
      expect((await statuses(store))[h(2)]).toBe('rolled_back');
    });

    it('keeps a row that a lagging backend did not show once the backend has caught up', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.gone.add(h(2)); // the backend that lists and looks up has not seen block 20, while the tip says the chain is far ahead
      c.state.tip = { height: 2000, slot: 40000 };
      await check(follower); // the first sighting only makes the row pending
      expect((await statuses(store))[h(2)]).toBe('valid');
      c.gone.delete(h(2)); // the backend catches up before the second check
      await check(follower);
      await check(follower);
      await check(follower);
      expect((await statuses(store))[h(2)]).toBe('valid');
    });

    it('retires a reverted registration that is the newest on the chain, with nothing listed above it', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20); // the newest registration, and the one that is reverted
      const follower = await start(c, { rollbackCheckIntervalMs: 3_600_000, rollbackConfirmMs: 900_000 });
      c.gone.add(h(2));
      clock += 3_600_000;
      await follower.step();
      expect((await statuses(store))[h(2)]).toBe('valid');
      clock += 600_000;
      await follower.step();
      expect((await statuses(store))[h(2)]).toBe('valid'); // under 15 minutes since the first sighting
      clock += 400_000;
      await follower.step();
      expect((await statuses(store))[h(2)]).toBe('rolled_back');
      expect((await server.latest()).nonce).toBe(1);
    });

    it('retires a reverted registration that is the only listed row in its window', async () => {
      const c = fakeChain(100);
      c.add(1, 1, 10);
      c.add(2, 2, 3000); // the lone registration in the last 200 blocks
      const follower = await start(c, { rollbackWindowBlocks: 200 });
      c.gone.add(h(2));
      await sweep(follower); // the evidence is the newest listed hash, which lies below the window
      expect((await statuses(store))[h(2)]).toBe('rolled_back');
      expect((await server.latest()).nonce).toBe(1);
    });

    it('confirms 15 minutes after the first check began, however long that check took', async () => {
      const c = fakeChain(100);
      for (let i = 1; i <= 3; i++) c.add(i, i, 10 * i);
      const follower = await start(c, { rollbackCheckIntervalMs: 3_600_000, rollbackConfirmMs: 900_000 });
      const real = c.provider.fetchTx.bind(c.provider);
      let slow = true;
      c.provider.fetchTx = async (hash) => {
        if (slow) clock += 100_000;
        return real(hash);
      };
      c.gone.add(h(3));
      clock += 3_600_000;
      const began = clock;
      await follower.step();
      slow = false;
      let minutes = -1;
      for (let m = 1; m <= 40 && minutes < 0; m++) {
        clock += 60_000;
        await follower.step();
        if ((await statuses(store))[h(3)] === 'rolled_back') minutes = Math.round((clock - began) / 60_000);
      }
      expect(minutes).toBeGreaterThan(0);
      expect(minutes).toBeLessThanOrEqual(15);
    });

    it('stores a re-included native script registration as first ingestion would when its script cannot be fetched', async () => {
      const key = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(79));
      const keyHex = Buffer.from(key.publicKey).toString('hex');
      const scriptCbor = cbor.encode([0, Buffer.from(getHash(keyHex, 28), 'hex')]).toString('hex');
      const policy = getHash(scriptCbor, 28);
      const payload: any = { 1: { 1: [0, `0x${policy}`, []], 2: [], 3: [0], 4: 1 }, 2: [[`0x${keyHex}`, '']] };
      payload[2][0][1] = `0x${Buffer.from(nacl.sign.detached(hexToBytes(normalizeForSignature(payload[1], false)), key.secretKey)).toString('hex')}`;
      const c = fakeChain(100);
      c.add(1, 0, 10, { payload });
      c.add(9, 0, 15, { payload: { junk: 9 } });
      const resolver = { fetchNativeScript: jest.fn(async () => null) };
      const follower = await start(c, { nativeScriptResolver: resolver });
      expect((await statuses(store))[h(1)]).toBe('unparsed');
      c.gone.add(h(1));
      await sweep(follower);
      expect((await statuses(store))[h(1)]).toBe('rolled_back');
      c.gone.delete(h(1));
      for (let i = 0; i < 3; i++) await check(follower);
      expect((await statuses(store))[h(1)]).toBe('unparsed'); // back in service, and no longer retried at every poll
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/could not be fetched/), expect.anything());
    });

    it('does not walk the listing when no stored row lies inside the window', async () => {
      const c = fakeChain(100);
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c, { rollbackWindowBlocks: 50 }); // tip 120, so the window starts at 70
      await check(follower);
      expect(c.calls).toContain('tip');
      expect(c.calls.filter((x) => x.startsWith('desc:'))).toHaveLength(1); // the tip probe only
    });

    it('retires only after the candidate is still missing at a second check later', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c, { rollbackCheckIntervalMs: 3_600_000, rollbackConfirmMs: 300_000 });
      c.gone.add(h(2));
      clock += 3_600_000;
      await follower.step(); // first sighting
      expect((await statuses(store))[h(2)]).toBe('valid');
      clock += 60_000;
      await follower.step();
      expect((await statuses(store))[h(2)]).toBe('valid'); // too soon
      clock += 250_000;
      await follower.step(); // the first poll after five minutes, not the next hourly run
      expect((await statuses(store))[h(2)]).toBe('rolled_back');
    });

    it('forgets a candidate that comes back between the two checks', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      c.add(2, 2, 20);
      const follower = await start(c);
      c.gone.add(h(2));
      await check(follower);
      c.gone.delete(h(2));
      await check(follower);
      c.gone.add(h(2));
      await check(follower); // a first sighting again
      expect((await statuses(store))[h(2)]).toBe('valid');
      await check(follower);
      expect((await statuses(store))[h(2)]).toBe('rolled_back');
    });

    it('runs the check during a backfill, and a backfill does not postpone it', async () => {
      const c = fakeChain(2);
      for (let i = 1; i <= 3; i++) c.add(i, i, 100 * i);
      await start(c);
      for (let i = 4; i <= 9; i++) c.add(i, i, 100 * i); // a burst while the process was down
      c.gone.add(h(3));
      const restarted = new Follower(c.provider, store, { reconcileIntervalMs: 1000, rollbackCheckIntervalMs: 1000, rollbackConfirmMs: 1000, now: () => clock, warn });
      await restarted.step(); // start
      expect(restarted.getMode()).toBe('backfill');
      for (let i = 0; i < 3; i++) {
        clock += 2000;
        await restarted.step();
      }
      expect(restarted.getMode()).toBe('backfill');
      expect((await statuses(store))[h(3)]).toBe('rolled_back');
    });

    it('does not stall the block index fill on rows that cannot be placed', async () => {
      const c = fakeChain(100);
      for (let i = 1; i <= 52; i++) c.add(i, 0, i, { payload: { junk: i }, noIndex: true });
      for (let i = 53; i <= 55; i++) c.add(i, 0, i, { payload: { junk: i }, index: i });
      const follower = await start(c);
      await forgetIndexes(store);
      await check(follower);
      await check(follower);
      const rows = await store.getCertificates();
      const filled = rows.filter((r) => r.blockIndex !== undefined).map((r) => r.txHash).sort();
      expect(filled).toEqual([h(53), h(54), h(55)]);
    });

    it('judges the rows above the depth a provider will list when the window is out of its reach', async () => {
      const c = fakeChain();
      for (let i = 1; i <= 8; i++) c.add(i, i, 10 * i);
      const follower = await start(c, { sweepCount: 2 });
      c.gone.add(h(7)); // above the depth reached
      c.gone.add(h(2)); // below it
      c.state.listError = (page, order) => order === 'desc' && page >= 3 && c.calls.filter((x) => x === 'desc:1').length > 1;
      c.state.listStatus = 400;
      await sweep(follower);
      const rows = await statuses(store);
      expect(rows[h(7)]).toBe('rolled_back');
      expect(rows[h(2)]).toBe('valid');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stopped before the rollback window/), expect.objectContaining({ depth: expect.any(Number) }));
    });

    it('has its own interval setting, independent of the reconciliation', async () => {
      const c = fakeChain();
      c.add(1, 1, 10);
      const off = await start(c, { rollbackCheckIntervalMs: 0, reconcileIntervalMs: 1000 });
      await check(off);
      expect(c.calls).not.toContain('tip');
      const on = await start(c, { rollbackCheckIntervalMs: 1000, reconcileIntervalMs: 0 });
      await check(on);
      expect(c.calls).toContain('tip');
    });

    it('makes no lookups when nothing needs one', async () => {
      const c = fakeChain();
      c.add(1, 0, 10, { payload: { junk: 1 } });
      c.add(2, 0, 20, { payload: { junk: 2 } });
      const follower = await start(c);
      await check(follower);
      expect(c.calls).toContain('tip');
      expect(c.calls.filter((x) => x.startsWith('tx:'))).toEqual([]);
    });

    it('undoes the whole change when a script cannot be fetched while a scope is judged again', async () => {
      const key = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(78));
      const keyHex = Buffer.from(key.publicKey).toString('hex');
      const scriptCbor = cbor.encode([0, Buffer.from(getHash(keyHex, 28), 'hex')]).toString('hex');
      const policy = getHash(scriptCbor, 28);
      const event = (n: number): ProviderEvent => {
        const payload: any = { 1: { 1: [0, `0x${policy}`, []], 2: [], 3: [0], 4: n }, 2: [[`0x${keyHex}`, '']] };
        const sig = nacl.sign.detached(hexToBytes(normalizeForSignature(payload[1], false)), key.secretKey);
        payload[2][0][1] = `0x${Buffer.from(sig).toString('hex')}`;
        return { txHash: h(n), blockHeight: n * 10, slot: n * 200, provider: 'fake', metadataKey: 867, payload, observedAt: new Date(n * 1000).toISOString() };
      };
      const good = { fetchNativeScript: async () => cbor.decode(Buffer.from(scriptCbor, 'hex')) };
      await ingestProviderEvents([1, 2, 3].map(event), store, { nativeScriptResolver: good });
      const before = await statuses(store);
      expect(Object.values(before)).toEqual(['valid', 'valid', 'valid']);
      await expect(
        applyScopeChange(store, { retire: new Set([`${h(1)}-867`]) }, policy, { nativeScriptResolver: { fetchNativeScript: async () => null } })
      ).rejects.toThrow(ScriptUnavailableError);
      expect(await statuses(store)).toEqual(before); // the retirement is undone with the rest
      await expect(
        applyScopeChange(store, { retire: new Set([`${h(1)}-867`]) }, policy, { nativeScriptResolver: { fetchNativeScript: async () => { throw new Error('down'); } } })
      ).rejects.toThrow('down');
      expect(await statuses(store)).toEqual(before);
      await applyScopeChange(store, { retire: new Set([`${h(1)}-867`]) }, policy, { nativeScriptResolver: good });
      expect(await statuses(store)).toEqual({ [h(1)]: 'rolled_back', [h(2)]: 'valid', [h(3)]: 'valid' });
    });

    it('asks a native script resolver once per policy while it judges a scope again', async () => {
      const key = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(77));
      const keyHex = Buffer.from(key.publicKey).toString('hex');
      const keyHash = getHash(keyHex, 28);
      const scriptCbor = cbor.encode([0, Buffer.from(keyHash, 'hex')]).toString('hex');
      const policy = getHash(scriptCbor, 28);
      const event = (n: number, height: number): ProviderEvent => {
        const payload: any = { 1: { 1: [0, `0x${policy}`, []], 2: [], 3: [0], 4: n }, 2: [[`0x${keyHex}`, '']] };
        const sig = nacl.sign.detached(hexToBytes(normalizeForSignature(payload[1], false)), key.secretKey);
        payload[2][0][1] = `0x${Buffer.from(sig).toString('hex')}`;
        return { txHash: h(n), blockHeight: height, slot: height * 20, provider: 'fake', metadataKey: 867, payload, observedAt: new Date(n * 1000).toISOString() };
      };
      const resolver = { fetchNativeScript: jest.fn(async () => cbor.decode(Buffer.from(scriptCbor, 'hex'))) };
      await ingestProviderEvents([1, 2, 3, 4, 5].map((n) => event(n, n * 10)), store, { nativeScriptResolver: resolver });
      expect((await store.getCertificates()).every((r) => r.status === 'valid')).toBe(true);
      resolver.fetchNativeScript.mockClear();
      const result = await applyScopeChange(store, { retire: new Set([`${h(1)}-867`]) }, policy, { nativeScriptResolver: resolver });
      expect(result.rejudged).toBe(4);
      expect(resolver.fetchNativeScript).toHaveBeenCalledTimes(1);
    });
  });
}

suite('in memory', async () => new InMemoryCertificateStore(), async () => undefined, describe);

const admin = url ? knexFactory({ client: 'pg', connection: url, migrations: { directory: './migrations', extension: 'ts' } }) : undefined;
const describeWithDb = url ? describe : describe.skip;

describeWithDb('PostgreSQL', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    await admin!.migrate.rollback(undefined, true);
    await admin!.migrate.latest();
  });
  afterAll(async () => {
    await admin!.destroy();
  });

  it('accepts the rolled_back status, rolls a transaction back, and keeps rolled back rows out of the known hashes', async () => {
    const store = new PgCertificateStore();
    await admin!('certificates').del();
    const record = {
      id: 'x-867', txHash: 'x', blockHeight: 1, slot: 1, provider: 'p', metadataKey: 867, rawPayload: {}, certificateType: 'cip-88',
      status: 'valid' as const, observedAt: '2026-01-01T00:00:00.000Z', validatedAt: '2026-01-01T00:00:00.000Z',
    };
    await store.upsertCertificate(record);
    await expect(
      store.withTransaction(async (tx) => {
        await tx.markRolledBack(['x-867']);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect((await store.getCertificates())[0].status).toBe('valid');
    await store.markRolledBack(['x-867']);
    const row = (await store.getCertificates())[0];
    expect(row.status).toBe('rolled_back');
    expect(row.validationErrors?.join(' ')).toMatch(/no longer on chain/);
    expect((await store.getStoredTxHashes(['x'])).size).toBe(0);
    expect((await store.getRolledBackTxHashes(['x'])).size).toBe(1);
    await store.close();
  });

  it('rewrites a row the database refuses instead of aborting the scope it is re-judged in', async () => {
    const store = new PgCertificateStore();
    await admin!('certificates').del();
    const c = fakeChain();
    c.add(1, 1, 10);
    c.add(2, 2, 20);
    let clock = 0;
    const follower = new Follower(c.provider, store, { now: () => clock, rollbackConfirmMs: 1000, warn: () => undefined, log: () => undefined });
    for (let i = 0; i < 5; i++) if ((await follower.step()).atTip) break;
    c.gone.add(h(2));
    clock += 3_600_000;
    await follower.step();
    clock += 2000;
    await follower.step();
    expect((await store.getCertificates({ txHash: h(2) }))[0].status).toBe('rolled_back');

    // The database refuses the first write of the re-included row (an out-of-range integer, SQLSTATE 22003).
    const proto = PgCertificateStore.prototype as any;
    const real = proto.upsertCertificate;
    let injected = false;
    proto.upsertCertificate = async function (record: any, serialised: any) {
      if (!injected && record.txHash === h(2)) {
        injected = true;
        return real.call(this, { ...record, slot: 2 ** 40 }, serialised);
      }
      return real.call(this, record, serialised);
    };
    try {
      c.gone.delete(h(2));
      clock += 60_000;
      await follower.step();
    } finally {
      proto.upsertCertificate = real;
    }
    const row = (await store.getCertificates({ txHash: h(2) }))[0];
    expect(row.status).toBe('invalid');
    expect(row.validationErrors?.join(' ')).toMatch(/storage rejected/);
    await store.close();
  });

  suite(
    'PostgreSQL',
    async () => {
      process.env.DATABASE_URL = url;
      await admin!('certificates').del();
      await admin!('provider_checkpoints').del();
      return new PgCertificateStore();
    },
    async (store) => (store as PgCertificateStore).close(),
    describe
  );
});
