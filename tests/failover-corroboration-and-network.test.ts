import { BlockfrostProvider } from '../src/providers/blockfrost';
import { FallbackProvider } from '../src/providers/fallback';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';
import { h, Member, policyPayload, poolPayload, START, Tx } from './helpers/fake-member';

// Corroboration of a retirement by a second member, the cadence of the check, network verification and per-member cursors.

const rows = async (store: InMemoryCertificateStore) => Object.fromEntries((await store.getCertificates()).map((r) => [r.txHash.slice(-2), `${r.status}:${r.provider}`]));
const poolTx = (i: number, height: number): Tx => ({ hash: h(i), height, slot: height * 20, index: 0, payload: poolPayload(i) });
const policyTx = (i: number, height: number): Tx => ({ hash: h(i), height, slot: height * 20, index: 0, payload: policyPayload(i) });

describe('failover corroboration and network checks', () => {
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
  const hourly = { rollbackCheckIntervalMs: 3_600_000 };
  const checkCycle = async (f: Follower) => {
    clock += 3_600_000;
    await f.step();
    clock += 16 * 60_000;
    await f.step();
  };

  describe('proof material for the cross-check', () => {
    const chain = (secondHeight: number): Tx[] => [poolTx(1, 1000), poolTx(2, secondHeight), poolTx(3, 9000)];
    function rig(secondHeight: number, tipAhead: number) {
      const c = chain(secondHeight);
      const a = new Member('koios', c, 10, () => clock);
      const b = new Member('demeter', c, 10, () => clock);
      const store = new InMemoryCertificateStore();
      const fb = new FallbackProvider([a, b], { now: () => clock, warn });
      const f = new Follower(fb, store, { now: () => clock, warn, reconcileIntervalMs: 0, ...hourly });
      const roll = async () => {
        await f.step();
        await f.step();
        const rolled = c.filter((t) => t.hash !== h(3));
        a.chain = rolled;
        b.chain = rolled;
        a.tipAhead = tipAhead;
        b.tipAhead = tipAhead;
      };
      return { store, f, roll };
    }

    it('retires a rolled back registration that is alone in its window', async () => {
      const r = rig(1100, 9100 - 1100);
      await r.roll();
      for (let i = 0; i < 2; i++) await checkCycle(r.f);
      expect((await rows(r.store))['03']).toBe('rolled_back:koios');
    });

    it('still retires one with a second registration in the window', async () => {
      const r = rig(8900, 200);
      await r.roll();
      for (let i = 0; i < 2; i++) await checkCycle(r.f);
      expect((await rows(r.store))['03']).toBe('rolled_back:koios');
    });
  });

  describe('a member that fails only on its script endpoint', () => {
    function rig(members: number) {
      const c = [1, 2, 3].map((i) => policyTx(i, 1000 + i * 20));
      const ms = ['koios', 'demeter', 'blockfrost'].slice(0, members).map((n) => new Member(n, c, 10, () => clock));
      const store = new InMemoryCertificateStore();
      const fb = new FallbackProvider(ms, { now: () => clock, warn });
      const f = new Follower(fb, store, { nativeScriptResolver: fb, now: () => clock, warn, reconcileIntervalMs: 0, ...hourly });
      const roll = async () => {
        await f.step();
        await f.step();
        ms[0].scriptFails = Array.from({ length: 10000 }, (_, i) => i + 1);
        const rolled = c.filter((t) => t.hash !== h(1));
        for (const m of ms) m.chain = rolled;
      };
      return { ms, store, f, roll };
    }

    it('with two members both reporting not found, retires after the normal two confirmations, judged again on the member that has the script', async () => {
      const r = rig(2);
      await r.roll();
      await checkCycle(r.f);
      expect((await rows(r.store))['01']).toBe('rolled_back:koios');
      expect(r.ms[1].scriptCalls).toBeGreaterThan(0);
      // The other scopes' rows are untouched.
      expect((await rows(r.store))['02']).toBe('valid:koios');
    });

    it('with three members does the same', async () => {
      const r = rig(3);
      await r.roll();
      await checkCycle(r.f);
      expect((await rows(r.store))['01']).toBe('rolled_back:koios');
    });

    it('keeps a waiting candidate pending: a check that cannot corroborate does not restart the two confirmations', async () => {
      const c = [1, 2, 3].map((i) => poolTx(i, 1000 + i * 20));
      const a = new Member('koios', c, 10, () => clock);
      const b = new Member('demeter', c, 10, () => clock);
      const store = new InMemoryCertificateStore();
      const fb = new FallbackProvider([a, b], { now: () => clock, warn });
      const f = new Follower(fb, store, { now: () => clock, warn, reconcileIntervalMs: 0, ...hourly });
      await f.step();
      await f.step();
      const rolled = c.filter((t) => t.hash !== h(2));
      a.chain = rolled;
      b.chain = rolled;
      clock += 3_600_000;
      await f.step(); // first sighting, corroborated
      b.failFetch = (x) => x === h(2);
      clock += 3_600_000;
      await f.step(); // the second member errors: nothing advances, the candidate stays pending
      expect((await rows(store))['02']).toBe('valid:koios');
      b.failFetch = undefined;
      clock += 3_600_000;
      await f.step(); // the second member answers: the first sighting still counts
      expect((await rows(store))['02']).toBe('rolled_back:koios');
    });

    it('drops a pending candidate when its transaction is seen again', async () => {
      const c = [1, 2, 3].map((i) => poolTx(i, 1000 + i * 20));
      const a = new Member('koios', c, 10, () => clock);
      const b = new Member('demeter', c, 10, () => clock);
      const store = new InMemoryCertificateStore();
      const fb = new FallbackProvider([a, b], { now: () => clock, warn });
      const f = new Follower(fb, store, { now: () => clock, warn, reconcileIntervalMs: 0, ...hourly });
      await f.step();
      await f.step();
      const rolled = c.filter((t) => t.hash !== h(2));
      a.chain = rolled;
      b.chain = rolled;
      clock += 3_600_000;
      await f.step();
      expect((f as any).pendingRetirements.size).toBe(1);
      a.chain = c;
      b.chain = c;
      clock += 3_600_000;
      await f.step();
      expect((f as any).pendingRetirements.size).toBe(0);
      expect((await rows(store))['02']).toBe('valid:koios');
    });
  });

  describe('cadence of the rollback check', () => {
    it('returns to the normal interval once a candidate only waits for a second member, and one corroborated check retires it when that member answers', async () => {
      const logs: string[] = [];
      const c = [1, 2, 3].map((i) => poolTx(i, 1000 + i * 20));
      const a = new Member('koios', c, 10, () => clock);
      const b = new Member('demeter', c, 10, () => clock);
      const store = new InMemoryCertificateStore();
      const fb = new FallbackProvider([a, b], { now: () => clock, warn });
      const f = new Follower(fb, store, { now: () => clock, warn, log: (m) => logs.push(m), reconcileIntervalMs: 0, ...hourly });
      await f.step();
      await f.step();
      const rolled = c.filter((t) => t.hash !== h(2));
      a.chain = rolled;
      b.chain = rolled;
      clock += 3_600_000;
      await f.step(); // first corroborated sighting: pending
      b.getTip = async () => {
        throw Object.assign(new Error('demeter down'), { status: 503 });
      };
      const before = logs.filter((m) => m === 'rollback check').length;
      for (let i = 0; i < 6 * 60; i++) {
        clock += 60_000;
        await f.step().catch(() => undefined);
      }
      const perHour = (logs.filter((m) => m === 'rollback check').length - before) / 6;
      expect(perHour).toBeLessThanOrEqual(1.5);
      expect((f as any).pendingRetirements.size).toBe(1);
      expect((await rows(store))['02']).toBe('valid:koios');
      b.getTip = Member.prototype.getTip.bind(b);
      clock += 3_600_000;
      await f.step();
      expect((await rows(store))['02']).toBe('rolled_back:koios');
    });
  });

  describe('verifying a member\'s network', () => {
    function rig(magicB: (b: Member) => void) {
      const ours = [1, 2].map((i) => poolTx(i, 100 + i));
      const theirs = [90, 91, 92].map((i) => poolTx(i, 9_000_000 + i));
      const a = new Member('koios', ours, 10, () => clock);
      a.magic = 1;
      const b = new Member('demeter', theirs, 10, () => clock);
      magicB(b);
      const store = new InMemoryCertificateStore();
      const fb = new FallbackProvider([a, b], { now: () => clock, warn, error, networkMagic: 1 });
      const f = new Follower(fb, store, { now: () => clock, warn: () => undefined, rollbackCheckIntervalMs: 0, reconcileIntervalMs: 0 });
      return { a, b, store, f };
    }

    it('a member whose genesis answer lacks the magic cannot serve', async () => {
      const r = rig((b) => (b.magic = undefined));
      await r.f.step();
      r.a.failList = () => true;
      await expect(r.f.step()).rejects.toThrow();
      expect(Object.keys(await rows(r.store)).sort()).toEqual(['01', '02']);
      expect(errors.some((e) => e.info?.member === 'demeter')).toBe(true);
    });

    it('a member whose genesis errors cannot serve until it answers, is logged at error, and is verified once it does', async () => {
      const r = rig((b) => {
        b.magicError = new Error('Demeter error 404: not found');
        b.chain = [1, 2].map((i) => poolTx(i, 100 + i)).concat([poolTx(3, 110)]);
      });
      await r.f.step();
      r.a.failList = () => true;
      for (let i = 0; i < 2; i++) {
        clock += 400_000;
        await r.f.step().catch(() => undefined);
      }
      expect(r.b.calls.filter((c) => c.startsWith('list')).length).toBe(0);
      expect(errors.filter((e) => e.info?.member === 'demeter').length).toBeGreaterThanOrEqual(2);
      r.b.magicError = undefined;
      r.b.magic = 1;
      clock += 400_000;
      await r.f.step();
      expect((await rows(r.store))['03']).toBe('valid:demeter');
    });

    it('a verified member whose genesis later errors keeps serving and is not cooled down', async () => {
      const r = rig((b) => {
        b.magic = 1;
        b.chain = [1, 2].map((i) => poolTx(i, 100 + i)).concat([poolTx(3, 110)]);
      });
      r.a.failList = () => true;
      await r.f.step(); // demeter verified and serves
      expect(r.b.magicCalls).toBe(1);
      r.b.magicError = new Error('genesis 500');
      clock += 400_000;
      r.b.chain.push(poolTx(4, 111));
      await r.f.step();
      expect((await rows(r.store))['04']).toBe('valid:demeter');
      expect(warns.some((w) => w.msg.startsWith('provider member failed') && w.info?.member === 'demeter')).toBe(false);
      expect(errors.some((e) => e.info?.member === 'demeter')).toBe(true);
    });

    it('a verified member that later reports another network is banned', async () => {
      const r = rig((b) => {
        b.magic = 1;
        b.chain = [1, 2].map((i) => poolTx(i, 100 + i));
      });
      r.a.failList = () => true;
      await r.f.step();
      r.b.magic = 764824073;
      clock += 400_000;
      await expect(r.f.step()).rejects.toThrow();
      expect(errors.some((e) => e.info?.member === 'demeter' && e.info?.networkMagic === 764824073)).toBe(true);
    });
  });

  it('after a restart a member never resumes a cursor saved by an unknown member', async () => {
    const chain: Tx[] = Array.from({ length: 6 }, (_, i) => poolTx(i + 1, 100 + i));
    const a = new Member('koios', chain, 2, () => clock);
    const b = new Member('demeter', chain, 2, () => clock);
    const store = new InMemoryCertificateStore();
    const seed = new Follower(a, store, { now: () => clock, rollbackCheckIntervalMs: 0, reconcileIntervalMs: 0 });
    for (let i = 0; i < 10; i++) if ((await seed.step()).atTip && seed.getMode() === 'tip') break;
    const fb = new FallbackProvider([a, b], { now: () => clock, warn });
    const f = new Follower(fb, store, { now: () => clock, warn, log: () => undefined, rollbackCheckIntervalMs: 0, reconcileIntervalMs: 0, maxTipPages: 1, tipCount: 2 }, { cursor: 37 });
    await f.step();
    a.failList = () => true;
    await f.step();
    a.failList = undefined;
    for (let i = 7; i <= 12; i++) chain.push(poolTx(i, 100 + i));
    b.failList = (p) => p >= 2;
    await f.step().catch(() => undefined);
    clock += 400_000;
    a.calls = [];
    await f.step().catch(() => undefined);
    expect(a.calls).not.toContain('list:asc:37');
  });

  it('one call spends at most a minute backing off, however long Retry-After asks', async () => {
    jest.useFakeTimers();
    const realFetch = global.fetch;
    let requests = 0;
    global.fetch = (async () => {
      requests++;
      return new Response('slow down', { status: 429, headers: { 'retry-after': '60' } });
    }) as typeof fetch;
    try {
      const p = new BlockfrostProvider({ name: 'demeter', projectId: 'k', network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000 });
      const result = p.getTip().catch((e) => e);
      for (let i = 0; i < 20; i++) await jest.advanceTimersByTimeAsync(61_000);
      expect(((await result) as { status?: number }).status).toBe(429);
      expect(requests).toBeLessThanOrEqual(2);
    } finally {
      global.fetch = realFetch;
      jest.useRealTimers();
    }
  });
});
