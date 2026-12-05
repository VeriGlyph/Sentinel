import { BlockfrostProvider } from '../src/providers/blockfrost';
import { FallbackProvider } from '../src/providers/fallback';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower, FollowerOptions } from '../src/services/follower';
import { h, Member, poolPayload, policyPayload, START, Tx } from './helpers/fake-member';

// Failure modes of members in a failover group: store errors, other networks, hung connections, stalled cursors.

const rows = async (store: InMemoryCertificateStore) => Object.fromEntries((await store.getCertificates()).map((r) => [r.txHash.slice(-2), `${r.status}:${r.provider}`]));
const poolTx = (i: number, height = 100 + i): Tx => ({ hash: h(i), height, slot: height * 20, index: 0, payload: poolPayload(i) });

describe('failover member faults', () => {
  let clock: number;
  const warns: { msg: string; info?: Record<string, unknown> }[] = [];
  const errors: { msg: string; info?: Record<string, unknown> }[] = [];
  const warn = (msg: string, info?: Record<string, unknown>) => warns.push({ msg, info });
  const error = (msg: string, info?: Record<string, unknown>) => errors.push({ msg, info });
  beforeEach(() => {
    clock = START;
    warns.length = 0;
    errors.length = 0;
  });
  const follower = (fb: FallbackProvider, store: InMemoryCertificateStore, options: FollowerOptions = {}) =>
    new Follower(fb, store, { now: () => clock, warn: () => undefined, log: () => undefined, rollbackCheckIntervalMs: 0, reconcileIntervalMs: 0, ...options });

  it('a store error raised inside skipKnown is not blamed on the member', async () => {
    const chain = [1, 2, 3].map((i) => poolTx(i));
    const a = new Member('koios', chain, 10, () => clock);
    a.usesSkipKnown = true;
    const b = new Member('demeter', chain, 10, () => clock);
    const store = new InMemoryCertificateStore();
    const fb = new FallbackProvider([a, b], { now: () => clock, warn });
    const f = follower(fb, store);
    await f.step();
    const orig = store.getStoredTxHashes.bind(store);
    let once = true;
    (store as any).getStoredTxHashes = async (x: string[]) => {
      if (once) {
        once = false;
        throw new Error('db connection reset');
      }
      return orig(x);
    };
    chain.push(poolTx(4, 110));
    await expect(f.step()).rejects.toThrow('db connection reset');
    expect(warns.some((w) => w.msg.startsWith('provider member failed'))).toBe(false);
    await f.step();
    expect((await rows(store))['04']).toBe('valid:koios');
  });

  it('a member that serves another chain is taken out of service and its registrations are not stored', async () => {
    const ours = [1, 2].map((i) => poolTx(i));
    const foreign = [90, 91, 92].map((i) => poolTx(i, 9_000_000 + i));
    const a = new Member('koios', ours, 10, () => clock);
    a.magic = 1;
    const b = new Member('demeter', foreign, 10, () => clock);
    b.magic = 764824073;
    const store = new InMemoryCertificateStore();
    const fb = new FallbackProvider([a, b], { now: () => clock, warn, error, networkMagic: 1 });
    const f = follower(fb, store);
    await f.step();
    a.failList = () => true;
    await expect(f.step()).rejects.toThrow();
    expect(Object.keys(await rows(store)).sort()).toEqual(['01', '02']);
    expect(errors.some((e) => e.info?.member === 'demeter' && e.info?.networkMagic === 764824073)).toBe(true);
    // Out of service until restart: not asked again, even when the preferred member recovers and fails again later.
    a.failList = undefined;
    b.calls.length = 0;
    a.failList = () => true;
    clock += 10 * 60_000;
    await expect(f.step()).rejects.toThrow();
    expect(b.calls.filter((c) => c.startsWith('list'))).toEqual([]);
  });

  it('a member on the right chain is used', async () => {
    const chain = [1, 2].map((i) => poolTx(i));
    const a = new Member('koios', chain, 10, () => clock);
    a.magic = 1;
    const b = new Member('demeter', chain, 10, () => clock);
    b.magic = 1;
    const fb = new FallbackProvider([a, b], { now: () => clock, warn, error, networkMagic: 1 });
    const store = new InMemoryCertificateStore();
    await follower(fb, store).step();
    expect(Object.values(await rows(store))).toEqual(['valid:koios', 'valid:koios']);
    expect(errors).toEqual([]);
    expect(a.magicCalls).toBe(1);
  });

  describe('rollback cross-check', () => {
    const rb: FollowerOptions = { rollbackCheckIntervalMs: 3_600_000 };
    const three = () => [1, 2, 3].map((i) => poolTx(i, 1000 + i * 20));
    function rig(chain: Tx[], opts: FollowerOptions = rb) {
      const a = new Member('koios', chain, 10, () => clock);
      const b = new Member('demeter', chain, 10, () => clock);
      const store = new InMemoryCertificateStore();
      const fb = new FallbackProvider([a, b], { now: () => clock, warn });
      const f = follower(fb, store, { warn, ...opts });
      return { a, b, store, fb, f };
    }
    /** Koios lags on h(2) only: its listing and lookup lack it. */
    const lagOn2 = (a: Member) => {
      a.hidden.add(h(2));
      const real = a.fetchTx.bind(a);
      a.fetchTx = async (x) => {
        if (x === h(2)) throw Object.assign(new Error(), new (require('../src/providers/provider').TxNotFoundError)(x));
        return real(x);
      };
    };

    it('a second member that answers not found to every lookup does not corroborate a retirement', async () => {
      const r = rig(three());
      await r.f.step();
      await r.f.step();
      lagOn2(r.a);
      r.b.lookupsBlind = true;
      clock += 3_600_000;
      await r.f.step();
      clock += 16 * 60_000;
      await r.f.step();
      expect((await rows(r.store))['02']).toBe('valid:koios');
    });

    it('a healthy second member that has the row keeps it', async () => {
      const r = rig(three());
      await r.f.step();
      await r.f.step();
      lagOn2(r.a);
      clock += 3_600_000;
      await r.f.step();
      clock += 16 * 60_000;
      await r.f.step();
      expect((await rows(r.store))['02']).toBe('valid:koios');
    });

    it('a second member whose tip is stale does not keep a rolled back row in service, and is cooled down', async () => {
      const chain = three();
      const r = rig(chain);
      const frozen = [...chain];
      r.b.chain = frozen;
      r.b.getTip = async () => ({ height: 1080, slot: 1080 * 20, time: (clock - 86_400_000) / 1000 });
      await r.f.step();
      await r.f.step();
      r.a.chain = chain.filter((t) => t.hash !== h(2));
      for (let i = 0; i < 3; i++) {
        clock += 3_600_000;
        await r.f.step();
        clock += 16 * 60_000;
        await r.f.step();
      }
      // The frozen member says "found", which counts for nothing: it did not answer. Retirement waits.
      expect(warns.some((w) => w.msg.includes('another has it'))).toBe(false);
      expect(warns.some((w) => w.msg.startsWith('provider member failed') && w.info?.member === 'demeter' && /cross-check/.test(String(w.info?.reason)))).toBe(true);
      expect((await rows(r.store))['02']).toBe('valid:koios');
    });

    it('a member that fails only on the script endpoint is cooled down, and the rollback change is applied on the next member', async () => {
      const chain = [1, 2, 3].map((i) => ({ hash: h(i), height: 1000 + i * 20, slot: (1000 + i * 20) * 20, index: 0, payload: policyPayload(i) }));
      const r = rig(chain, { ...rb, nativeScriptResolver: undefined });
      (r.f as any).options.nativeScriptResolver = r.fb;
      await r.f.step();
      await r.f.step();
      expect(Object.values(await rows(r.store)).every((v) => v.startsWith('valid'))).toBe(true);
      r.a.scriptFails = Array.from({ length: 1000 }, (_, i) => i + 1);
      r.a.chain = chain.filter((t) => t.hash !== h(1));
      r.b.chain = r.a.chain;
      const cycle = async () => {
        clock += 3_600_000;
        await r.f.step();
        clock += 16 * 60_000;
        await r.f.step();
      };
      for (let i = 0; i < 2; i++) await cycle();
      // The member is cooled down and the check is repeated on the next member, which still counts the cooled one's
      // not-found of the same check: the row is retired, judged again with the script that member can fetch.
      expect(warns.some((w) => w.msg.startsWith('provider member failed') && w.info?.member === 'koios')).toBe(true);
      expect(warns.some((w) => w.msg === 'provider member changed' && w.info?.to === 'demeter')).toBe(true);
      expect((await rows(r.store))['01'].startsWith('rolled_back')).toBe(true);
    });

    it('a rollback attempt that fails over does not advance the check counters', async () => {
      const r = rig(three());
      await r.f.step();
      await r.f.step();
      const runs = (r.f as any).checkRuns as number;
      r.a.failTipFrom = r.a.tipCalls + 1; // the next tip request, the check's own, fails
      clock += 3_600_000;
      await r.f.step();
      expect((r.f as any).checkRuns).toBe(runs + 1);
    });

    it('the rollback run logs its member', async () => {
      const r = rig(three());
      const logs: string[] = [];
      (r.f as any).options.log = (m: string, i?: Record<string, unknown>) => logs.push(`${m} ${JSON.stringify(i ?? {})}`);
      await r.f.step();
      await r.f.step();
      expect(logs.some((l) => l.startsWith('rollback check') && l.includes('koios'))).toBe(true);
    });
  });

  it('a member that fails only past the stored frontier does not stall a long backfill', async () => {
    const N = 60;
    const chain = Array.from({ length: N }, (_, i) => poolTx(i + 1));
    const a = new Member('koios', chain, 2, () => clock);
    const b = new Member('demeter', chain, 2, () => clock);
    a.failFetch = () => true;
    const store = new InMemoryCertificateStore();
    const fb = new FallbackProvider([a, b], { now: () => clock, warn: () => undefined, cooldownMs: 50_000, healthIntervalMs: 1e12 });
    const f = follower(fb, store);
    for (let i = 0; i < 400; i++) {
      try {
        await f.step();
      } catch {
        /* as index.ts */
      }
      clock += 5_000;
    }
    expect((await store.getCertificates()).length).toBe(N);
  });

  it('a member that returns after its cool-down resumes its own cursor, not the other member\'s', async () => {
    const chain = Array.from({ length: 12 }, (_, i) => poolTx(i + 1));
    const a = new Member('koios', chain, 2, () => clock);
    const b = new Member('demeter', chain, 3, () => clock);
    const fb = new FallbackProvider([a, b], { now: () => clock, warn: () => undefined, cooldownMs: 10_000 });
    const store = new InMemoryCertificateStore();
    const f = follower(fb, store);
    await f.step();
    await f.step(); // koios walked pages 1 and 2
    a.failList = () => true;
    await f.step(); // koios fails; demeter starts its own walk at page 1
    expect(b.calls.filter((c) => c.startsWith('list:asc'))[0]).toBe('list:asc:1');
    await f.step();
    a.failList = undefined;
    clock += 11_000;
    a.calls.length = 0;
    await f.step();
    expect(a.calls.find((c) => c.startsWith('list:asc'))).toBe('list:asc:3');
  });

  it('a Blockfrost-class member that hangs fails over', async () => {
    const realFetch = global.fetch;
    let signal: AbortSignal | null | undefined;
    global.fetch = ((_: unknown, init?: RequestInit) => {
      signal = init?.signal;
      return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    }) as typeof fetch;
    try {
      const d = new BlockfrostProvider({ name: 'demeter', projectId: 'k', network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000, requestTimeoutMs: 50 });
      const k = new Member('koios', [], 10, () => clock);
      const fb = new FallbackProvider([d, k], { warn });
      expect(await fb.run(async (m) => m)).toBe('koios');
      expect(signal).toBeDefined();
    } finally {
      global.fetch = realFetch;
    }
  });

  it('logs every change of member with its reason, the return to the preferred member included', async () => {
    const chain = [1, 2, 3].map((i) => poolTx(i));
    const a = new Member('koios', chain, 10, () => clock);
    const b = new Member('demeter', chain, 10, () => clock);
    const fb = new FallbackProvider([a, b], { now: () => clock, warn, cooldownMs: 60_000 });
    const f = follower(fb, new InMemoryCertificateStore());
    a.failList = () => true;
    await f.step();
    a.failList = undefined;
    clock += 61_000;
    await f.step();
    const changes = warns.filter((w) => w.msg === 'provider member changed').map((w) => `${w.info?.from}>${w.info?.to}`);
    expect(changes).toEqual(['koios>demeter', 'demeter>koios']);
    expect(warns.filter((w) => w.msg === 'provider member changed').every((w) => typeof w.info?.reason === 'string')).toBe(true);
  });

  it('the cool-down warning names the member that actually serves next', async () => {
    const chain = [1, 2].map((i) => poolTx(i));
    const a = new Member('koios', chain, 10, () => clock);
    const b = new Member('demeter', chain, 10, () => clock);
    const c = new Member('blockfrost', chain, 10, () => clock);
    const fb = new FallbackProvider([a, b, c], { now: () => clock, warn });
    // A failure the caller handled itself: the next run starts with the next member in order, which is not the one that just failed.
    await fb.run(async () => {
      fb.noteFailure(await fb.listPage(1, 'asc', 10).then(() => Object.assign(new Error('x'), {}), (e) => e));
      return 1;
    });
    // A cross-check failure of the second member: the next run still starts with the first.
    const store = new InMemoryCertificateStore();
    expect(warns).toEqual([]);
    const f = follower(fb, store, { rollbackCheckIntervalMs: 3_600_000 });
    await f.step();
    await f.step();
    a.hidden.add(h(2));
    const real = a.fetchTx.bind(a);
    a.fetchTx = async (x) => (x === h(2) ? Promise.reject(new (require('../src/providers/provider').TxNotFoundError)(x)) : real(x));
    b.failFetch = (x) => x === h(2);
    clock += 3_600_000;
    await f.step();
    const failed = warns.find((w) => w.msg.startsWith('provider member failed') && w.info?.member === 'demeter');
    expect(failed?.info?.next).toBe('koios');
  });

  it('a stale member passed over for a fresh one that then fails is still a last resort', async () => {
    const chain = [1, 2].map((i) => poolTx(i));
    const a = new Member('koios', chain, 10, () => clock);
    a.lagSeconds = 5000;
    const b = new Member('demeter', chain, 10, () => clock);
    b.failList = () => true;
    const fb = new FallbackProvider([a, b], { now: () => clock, warn });
    const store = new InMemoryCertificateStore();
    const f = follower(fb, store);
    await f.step();
    expect(Object.values(await rows(store)).every((v) => v === 'valid:koios')).toBe(true);
  });
});
