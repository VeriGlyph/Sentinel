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
