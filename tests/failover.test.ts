import knexFactory from 'knex';
import nacl from 'tweetnacl';
import { getHash, normalizeForSignature } from '../src/lib/cip88';
import { hexToBytes } from '../src/lib/hex';
import { FallbackProvider } from '../src/providers/fallback';
import { LabelItem, ProviderClient, TipInfo, TxNotFoundError, TxPosition } from '../src/providers/provider';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { PgCertificateStore } from '../src/services/db';
import { Follower, FollowerOptions } from '../src/services/follower';

// Provider failover and the rollback cross-check, with fake members that share one chain, against an in-memory
// store and, when TEST_DATABASE_URL is set (as in pg-store.test.ts), against PostgreSQL.

const url = process.env.TEST_DATABASE_URL;
const databaseName = url ? new URL(url).pathname.replace(/^\//, '') : '';
if (url && !/test/i.test(databaseName)) {
  throw new Error(`TEST_DATABASE_URL names the database "${databaseName}"; the name must contain "test" because this suite drops its tables`);
}

const h = (i: number) => i.toString(16).padStart(64, '0');
const calidus = (n: number) => Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(n)).publicKey).toString('hex');
const cold = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(50));
const coldHex = Buffer.from(cold.publicKey).toString('hex');
const poolId = getHash(coldHex, 28);

function poolPayload(nonce: number) {
  const payload: any = { 0: 2, 1: { 1: [1, `0x${poolId}`], 2: [], 3: [0], 4: nonce, 7: `0x${calidus(nonce)}` }, 2: [[`0x${coldHex}`, '']] };
  const sig = nacl.sign.detached(hexToBytes(normalizeForSignature(payload[1], true)), cold.secretKey);
  payload[2][0][1] = `0x${Buffer.from(sig).toString('hex')}`;
  return payload;
}

interface Tx {
  hash: string;
  nonce: number;
  height: number;
  slot: number;
  index: number;
}

const START = 1_700_000_000_000;

/** One member's view of a chain it shares with the others; each member can fail, lag, or disagree on its own. */
class FakeMember implements ProviderClient {
  calls: string[] = [];
  hidden = new Set<string>();
  gone = new Set<string>();
  /** Positions this member reports instead of the chain's. */
  moved = new Map<string, { height: number; slot: number }>();
  failList: ((page: number, order: string) => boolean) | undefined;
  failFetch: ((hash: string) => boolean) | undefined;
  failTip = false;
  emptyListing = false;
  /** Seconds the tip block is behind the clock; undefined for a member that does not say. */
  lagSeconds: number | undefined = 0;
  tipAhead = 100;
  constructor(
    public readonly name: string,
    private readonly chain: Tx[],
    private readonly pageSize: number,
    private readonly clock: () => number,
    private readonly inListing = false
  ) {}
  getPageSize() {
    return this.pageSize;
  }
  async getTip(): Promise<TipInfo> {
    this.calls.push('tip');
    if (this.failTip) throw Object.assign(new Error('tip failed'), { status: 500 });
    const top = Math.max(0, ...this.chain.map((t) => t.height)) + this.tipAhead;
    return { height: top, slot: top * 20, ...(this.lagSeconds === undefined ? {} : { time: this.clock() / 1000 - this.lagSeconds }) };
  }
  private pos(t: Tx) {
    const m = this.moved.get(t.hash);
    return { height: m?.height ?? t.height, slot: m?.slot ?? t.slot };
  }
  async listPage(page: number, order: 'asc' | 'desc', count: number): Promise<LabelItem[]> {
    this.calls.push(`list:${order}:${page}`);
    if (this.failList?.(page, order)) throw Object.assign(new Error(`${this.name} unavailable`), { status: 503 });
    if (this.emptyListing) return [];
    let all = this.chain.filter((t) => !this.hidden.has(t.hash) && !this.gone.has(t.hash)).sort((a, b) => a.height - b.height || a.index - b.index);
    if (order === 'desc') all = [...all].reverse();
    return all.slice((page - 1) * count, page * count).map((t) => ({
      txHash: t.hash,
      metadataKey: 867,
      payload: poolPayload(t.nonce),
      blockIndex: t.index,
      ...(this.inListing ? { blockHeight: this.pos(t).height, slot: this.pos(t).slot } : {}),
    }));
  }
  async fetchTx(hash: string): Promise<TxPosition> {
    this.calls.push(`tx:${hash.slice(-2)}`);
    if (this.failFetch?.(hash)) throw Object.assign(new Error(`${this.name} lookup failed`), { status: 500 });
    const t = this.chain.find((c) => c.hash === hash);
    if (!t || this.gone.has(hash)) throw new TxNotFoundError(hash);
    return { txHash: hash, blockHeight: this.pos(t).height, slot: this.pos(t).slot, blockIndex: t.index };
  }
  listCalls() {
    return this.calls.filter((c) => c.startsWith('list:'));
  }
}

type AnyStore = InMemoryCertificateStore | PgCertificateStore;

const statuses = async (store: AnyStore) => Object.fromEntries((await store.getCertificates()).map((r) => [r.txHash, r.status])) as Record<string, string>;
const providers = async (store: AnyStore) => Object.fromEntries((await store.getCertificates()).map((r) => [r.txHash, r.provider])) as Record<string, string>;

function suite(name: string, makeStore: () => Promise<AnyStore>, cleanup: (store: AnyStore) => Promise<void>, describeFn: typeof describe) {
  describeFn(`provider failover (${name})`, () => {
    let store: AnyStore;
    let clock: number;
    const warns: { msg: string; info?: Record<string, unknown> }[] = [];
    const warn = (msg: string, info?: Record<string, unknown>) => warns.push({ msg, info });

    beforeEach(async () => {
      store = await makeStore();
      clock = START;
      warns.length = 0;
    });
    afterEach(async () => cleanup(store));

    /** `n` registrations of one pool, two per block height, and two members that share them. */
    function rig(n = 7, options: { sizes?: [number, number]; follower?: FollowerOptions; inListing?: boolean; cooldownMs?: number; maxLagSeconds?: number } = {}) {
      const chain: Tx[] = Array.from({ length: n }, (_, i) => ({ hash: h(i + 1), nonce: i + 1, height: 1000 + Math.floor(i / 2), slot: (1000 + Math.floor(i / 2)) * 20, index: i % 2 }));
      const now = () => clock;
      const a = new FakeMember('koios', chain, options.sizes?.[0] ?? 2, now, options.inListing);
      const b = new FakeMember('demeter', chain, options.sizes?.[1] ?? 3, now);
      const provider = new FallbackProvider([a, b], { now, warn, cooldownMs: options.cooldownMs ?? 300_000, maxLagSeconds: options.maxLagSeconds });
      const follower = new Follower(provider, store, {
        now,
        warn,
        log: () => undefined,
        reconcileIntervalMs: 0,
        rollbackCheckIntervalMs: 0,
        sweepCount: 100,
        ...options.follower,
      });
      const run = async (max = 30) => {
        for (let i = 0; i < max; i++) if ((await follower.step()).atTip) return;
        throw new Error('never reached the tip');
      };
      return { chain, a, b, provider, follower, run };
    }

    describe('a step that fails', () => {
      it('completes a backfill on the secondary when the primary fails on page 2, with no row skipped or doubled', async () => {
        const r = rig(7);
        r.a.failList = (page) => page === 2;
        await r.run();
        const rows = await store.getCertificates();
        expect(rows.map((x) => x.txHash).sort()).toEqual(r.chain.map((t) => t.hash));
        expect(new Set(rows.map((x) => x.id)).size).toBe(7);
        // The primary supplied page 1; after its failure the walk restarted at page 1 on the secondary, whose pages are of 3.
        const by = await providers(store);
        expect(by[h(1)]).toBe('koios');
        expect(by[h(2)]).toBe('koios');
        expect(by[h(7)]).toBe('demeter');
        expect(r.b.listCalls().filter((c) => c.startsWith('list:asc'))[0]).toBe('list:asc:1');
        expect(Object.values(await statuses(store)).every((s) => s === 'valid')).toBe(true);
        expect(warns.some((w) => w.msg === 'provider member failed; cooling down' && w.info?.member === 'koios' && w.info?.next === 'demeter')).toBe(true);
      });

      it('completes on the secondary when the primary fails on page 1, within the same poll', async () => {
        const r = rig(4);
        r.a.failList = () => true;
        const step = await r.follower.step();
        expect(step.ingested).toBeGreaterThan(0);
        expect(r.a.listCalls().length).toBe(1);
        expect(Object.values(await providers(store))).toEqual(Array(await (await store.getCertificates()).length).fill('demeter'));
        await r.run();
        expect((await store.getCertificates()).length).toBe(4);
      });

      it('completes on the secondary when the primary fails on fetchTx', async () => {
        const r = rig(5);
        r.a.failFetch = (hash) => hash === h(3);
        await r.run();
        expect((await store.getCertificates()).map((x) => x.txHash).sort()).toEqual(r.chain.map((t) => t.hash));
        const by = await providers(store);
        expect(by[h(1)]).toBe('koios');
        expect(by[h(3)]).toBe('demeter');
      });

      it('does not mix listings: a tip walk that fails on its second page restarts at page 1 on the secondary', async () => {
        const r = rig(6, { sizes: [2, 2] });
        await r.run();
        // Two registrations arrive; the primary dies after listing the newest page.
        r.chain.push({ hash: h(7), nonce: 7, height: 1010, slot: 20200, index: 0 }, { hash: h(8), nonce: 8, height: 1011, slot: 20220, index: 0 });
        r.chain.push({ hash: h(9), nonce: 9, height: 1012, slot: 20240, index: 0 });
        r.a.failList = (page) => page === 2;
        r.a.calls.length = 0;
        await r.follower.step();
        expect(r.a.listCalls()).toEqual(['list:desc:1', 'list:desc:2']);
        expect(r.b.listCalls()[0]).toBe('list:desc:1');
        expect((await store.getCertificates()).length).toBe(9);
      });

      it('tries each member at most once per poll and throws when all fail', async () => {
        const r = rig(4);
        r.a.failList = () => true;
        r.b.failList = () => true;
        await expect(r.follower.step()).rejects.toThrow(/unavailable/);
        expect(r.a.listCalls().length).toBe(1);
        expect(r.b.listCalls().length).toBe(1);
      });

      it('does not switch for TxNotFoundError', async () => {
        const r = rig(4);
        await r.run();
        r.chain.push({ hash: h(9), nonce: 9, height: 1100, slot: 22000, index: 0 });
        r.a.hidden.add(h(9));
        r.a.gone.add(h(9));
        // Listed by the primary through a lookup that then says not found: the step fails as before and the primary stays preferred.
        const listPage = r.a.listPage.bind(r.a);
        r.a.listPage = async (...args) => [...(await listPage(...args)), ...(args[1] === 'desc' && args[0] === 1 ? [{ txHash: h(9), metadataKey: 867, payload: poolPayload(9) }] : [])];
        await expect(r.follower.step()).rejects.toBeInstanceOf(TxNotFoundError);
        expect(r.b.calls).toEqual([]);
        expect(warns.some((w) => w.msg === 'provider member failed; cooling down')).toBe(false);
        r.a.calls.length = 0;
        await expect(r.follower.step()).rejects.toBeInstanceOf(TxNotFoundError);
        expect(r.a.listCalls().length).toBeGreaterThan(0);
        expect(r.b.calls).toEqual([]);
      });
    });

    describe('cool-down', () => {
      it('prefers the primary again after the cool-down, and restarts the walk at page 1 on it', async () => {
        const r = rig(7, { cooldownMs: 60_000 });
        r.a.failList = (page) => page === 2;
        await r.run();
        r.a.failList = undefined;
        // Still cooling: the secondary serves.
        r.a.calls.length = 0;
        await r.follower.step();
        expect(r.a.calls).toEqual([]);
        clock += 61_000;
        r.chain.push({ hash: h(8), nonce: 8, height: 1500, slot: 30000, index: 0 });
        await r.follower.step();
        expect(r.a.calls.length).toBeGreaterThan(0);
        expect((await providers(store))[h(8)]).toBe('koios');
      });

      it('tries the members in order when every one is cooling down', async () => {
        const r = rig(4, { cooldownMs: 600_000 });
        r.a.failList = () => true;
        r.b.failList = () => true;
        await expect(r.follower.step()).rejects.toThrow();
        r.a.calls.length = 0;
        r.b.calls.length = 0;
        r.a.failList = undefined;
        await r.follower.step();
        expect(r.a.listCalls().length).toBeGreaterThan(0);
        expect(r.b.listCalls().length).toBe(0);
      });
    });

    describe('silent failures', () => {
      it('skips a member whose tip block is too old, and checks a tip at most once per interval', async () => {
        const r = rig(4, { maxLagSeconds: 600 });
        r.a.lagSeconds = 1200;
        await r.run();
        expect(r.a.listCalls()).toEqual([]);
        expect(r.a.calls.filter((c) => c === 'tip').length).toBe(1);
        expect(Object.values(await providers(store)).every((p) => p === 'demeter')).toBe(true);
        expect(warns.some((w) => w.info?.member === 'koios' && /seconds old/.test(String(w.info?.reason)))).toBe(true);
      });

      it('uses a member again once its tip catches up', async () => {
        const r = rig(4, { cooldownMs: 300_000 });
        r.a.lagSeconds = 1200;
        await r.run();
        r.a.lagSeconds = 0;
        clock += 301_000;
        r.chain.push({ hash: h(8), nonce: 8, height: 1500, slot: 30000, index: 0 });
        await r.follower.step();
        expect((await providers(store))[h(8)]).toBe('koios');
      });

      it('takes a member that does not say its tip time as fresh', async () => {
        const r = rig(3);
        r.a.lagSeconds = undefined;
        await r.run();
        expect(Object.values(await providers(store)).every((p) => p === 'koios')).toBe(true);
      });

      it('uses the member with the newest tip when every member is stale, and does not cycle', async () => {
        const r = rig(4);
        r.a.lagSeconds = 5000;
        r.b.lagSeconds = 5000;
        r.b.tipAhead = 200; // the secondary is further along
        await r.run();
        expect(r.a.listCalls()).toEqual([]);
        expect(r.b.listCalls().length).toBeGreaterThan(0);
        expect(Object.values(await providers(store)).every((p) => p === 'demeter')).toBe(true);
        expect(warns.some((w) => /no provider member has a fresh tip/.test(w.msg))).toBe(true);
        // A failure of that one is not retried on the stale one.
        r.b.failList = () => true;
        r.chain.push({ hash: h(9), nonce: 9, height: 1500, slot: 30000, index: 0 });
        await expect(r.follower.step()).rejects.toThrow(/unavailable/);
        expect(r.a.listCalls()).toEqual([]);
      });

      it('treats an empty listing as a failure when rows are stored, and not when the store is empty', async () => {
        const empty = rig(3);
        empty.a.emptyListing = true;
        await empty.follower.step();
        expect(empty.a.listCalls().length).toBeGreaterThan(0);
        expect(warns.some((w) => w.info?.member === 'koios')).toBe(false); // nothing stored: an empty listing is believed
        await cleanup(store);
        store = await makeStore();

        const r = rig(5);
        await r.run();
        r.a.emptyListing = true;
        r.chain.push({ hash: h(9), nonce: 9, height: 1500, slot: 30000, index: 0 });
        await r.follower.step();
        expect(warns.some((w) => w.info?.member === 'koios' && /listed no registrations/.test(String(w.info?.reason)))).toBe(true);
        expect((await providers(store))[h(9)]).toBe('demeter');
      });
    });

    describe('rollback cross-check', () => {
      const rollbackOptions: FollowerOptions = { rollbackCheckIntervalMs: 1000, rollbackConfirmMs: 1000, rollbackWindowBlocks: 2160 };
      const check = async (follower: Follower) => {
        clock += 2000;
        await follower.step();
      };
      async function settled() {
        const r = rig(5, { follower: rollbackOptions, sizes: [2, 2] });
        await r.run();
        await check(r.follower); // the first check runs on a healthy chain
        r.a.calls.length = 0;
        r.b.calls.length = 0;
        return r;
      }

      it('retires a row after two confirmations when both members cannot find it', async () => {
        const r = await settled();
        r.a.gone.add(h(5));
        r.b.gone.add(h(5));
        await check(r.follower);
        expect((await statuses(store))[h(5)]).toBe('valid');
        expect(warns.some((w) => /retired if it is still missing/.test(w.msg))).toBe(true);
        await check(r.follower);
        expect((await statuses(store))[h(5)]).toBe('rolled_back');
        expect((await statuses(store))[h(4)]).toBe('valid');
      });

      it('keeps the row, at the second member position, when the second member finds it', async () => {
        const r = await settled();
        r.a.gone.add(h(5));
        r.b.moved.set(h(5), { height: 1200, slot: 24000 });
        await check(r.follower);
        await check(r.follower);
        await check(r.follower);
        const row = (await store.getCertificates({ txHash: h(5) }))[0];
        expect(row.status).toBe('valid');
        expect(row.blockHeight).toBe(1200);
        expect(row.slot).toBe(24000);
      });

      it('does not advance when the second member errors, and retires once it answers again', async () => {
        const r = await settled();
        r.a.gone.add(h(5));
        r.b.gone.add(h(5));
        r.b.failFetch = (hash) => hash === h(5);
        for (let i = 0; i < 3; i++) await check(r.follower);
        expect((await statuses(store))[h(5)]).toBe('valid');
        expect(warns.some((w) => /retired if it is still missing/.test(w.msg))).toBe(false);
        expect(warns.some((w) => /no other provider confirms/.test(w.msg))).toBe(true);
        r.b.failFetch = undefined;
        clock += 400_000; // the second member's cool-down ends
        await check(r.follower);
        await check(r.follower);
        expect((await statuses(store))[h(5)]).toBe('rolled_back');
      });

      it('does not advance while the second member is cooling down', async () => {
        const r = await settled();
        r.a.gone.add(h(5));
        r.b.gone.add(h(5));
        // The primary fails a poll, which cools it down; the secondary serves from then on, and the only other member is cooling.
        r.a.failList = () => true;
        await check(r.follower);
        r.a.failList = undefined;
        await check(r.follower);
        await check(r.follower);
        expect((await statuses(store))[h(5)]).toBe('valid');
      });

      it('does not advance when the second member is not far enough past the row', async () => {
        const r = await settled();
        r.a.gone.add(h(5));
        r.b.gone.add(h(5));
        r.b.tipAhead = -1000; // its tip is below the row
        await check(r.follower);
        await check(r.follower);
        expect((await statuses(store))[h(5)]).toBe('valid');
        expect(warns.some((w) => /no other provider confirms/.test(w.msg))).toBe(true);
      });
    });

    describe('rows record the supplying member', () => {
      it('records each member for what it supplied, and the group key does not depend on the order', async () => {
        const r = rig(5);
        r.a.failFetch = (hash) => hash === h(4);
        await r.run();
        const by = await providers(store);
        expect(new Set(Object.values(by))).toEqual(new Set(['koios', 'demeter']));
        const swapped = new FallbackProvider([r.b, r.a]);
        expect(swapped.checkpointKey).toBe(r.provider.checkpointKey);
        expect(r.provider.checkpointKey).toBe('demeter+koios');
      });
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
