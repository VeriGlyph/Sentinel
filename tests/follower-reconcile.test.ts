import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';
import { LabelItem, ProviderClient } from '../src/providers/provider';

const h = (i: number) => i.toString(16).padStart(64, '0');

/** A provider over an editable listing, with hooks to interfere with a listing while it is being read. */
function fakeProvider(pageSize = 3) {
  const items: string[] = [];
  const calls: string[] = [];
  let onList: ((page: number, order: string) => void) | undefined;
  let shape: ((page: number, order: string, result: LabelItem[]) => LabelItem[]) | undefined;
  const provider: ProviderClient = {
    name: 'fake',
    getPageSize: () => pageSize,
    async listPage(page, order, count) {
      calls.push(`${order}:${page}:${count}`);
      onList?.(page, order);
      const all = order === 'asc' ? items : [...items].reverse();
      const result = all.slice((page - 1) * count, page * count).map((t) => ({ txHash: t, metadataKey: 867, payload: { junk: t } }));
      return shape ? shape(page, order, result) : result;
    },
    async fetchTx(t) {
      calls.push(`tx:${t.slice(-2)}`);
      return { txHash: t, blockHeight: 1, slot: 1 };
    },
  };
  return {
    provider,
    items,
    calls,
    onList: (f?: typeof onList) => (onList = f),
    shape: (f?: typeof shape) => (shape = f),
  };
}

const stored = async (store: InMemoryCertificateStore) => new Set((await store.getCertificates()).map((r) => r.txHash));

async function caughtUp(count: number, opts: ConstructorParameters<typeof Follower>[2] = {}) {
  const f = fakeProvider();
  const store = new InMemoryCertificateStore();
  for (let i = 1; i <= count; i++) f.items.push(h(i));
  const follower = new Follower(f.provider, store, { reconcileIntervalMs: 0, ...opts });
  for (let i = 0; i < 5; i++) if ((await follower.step()).atTip) break;
  return { f, store, follower };
}

describe('tip walk against listings that change under it', () => {
  it('A: a rollback that lists a stored transaction after a new one does not hide the new one', async () => {
    const { f, store, follower } = await caughtUp(7);
    f.items.pop(); // tx 7 rolled back
    f.items.push(h(8)); // tx 8 lands
    f.items.push(h(7)); // tx 7 is included again, after it
    for (let i = 0; i < 3; i++) await follower.step();
    expect((await stored(store)).has(h(8))).toBe(true);
  });

  it('B: a rollback while the walk reads its second page loses nothing within a few polls', async () => {
    const { f, store, follower } = await caughtUp(3);
    for (let i = 4; i <= 13; i++) f.items.push(h(i));
    f.onList((page) => {
      if (page === 2) f.items.splice(f.items.indexOf(h(13)), 1);
    });
    await follower.step();
    f.onList(undefined);
    for (let i = 0; i < 3; i++) await follower.step();
    const s = await stored(store);
    for (let i = 4; i <= 12; i++) expect(s.has(h(i))).toBe(true);
  });

  it('C: one short page in the middle of a walk does not end it, and the sweep finds what it dropped', async () => {
    let clock = 0;
    const { f, store, follower } = await caughtUp(3, { tipCount: 5, reconcileIntervalMs: 1000, now: () => clock });
    for (let i = 4; i <= 13; i++) f.items.push(h(i));
    let short = true;
    f.shape((page, order, result) => {
      if (order === 'desc' && page === 2 && short) {
        short = false;
        return result.slice(0, 4);
      }
      return result;
    });
    await follower.step();
    const afterWalk = await stored(store);
    // the walk went on to the next page: only the item the short page left out is missing
    expect([...afterWalk].length).toBe(12);
    clock = 5000;
    await follower.step();
    for (let i = 1; i <= 13; i++) expect((await stored(store)).has(h(i))).toBe(true);
  });
});

describe('reconciliation sweep', () => {
  it('ingests an unknown transaction hidden below a known page, and logs that it came out of order', async () => {
    let clock = 0;
    const log = jest.fn();
    const { f, store, follower } = await caughtUp(9, { reconcileIntervalMs: 1000, now: () => clock, log });
    f.items.splice(1, 0, h(100)); // a transaction that appears deep in the history, never in the newest page
    clock = 500;
    await follower.step();
    expect((await stored(store)).has(h(100))).toBe(false); // not due yet
    f.calls.length = 0;
    clock = 2000;
    const r = await follower.step();
    expect(r.ingested).toBe(1);
    expect((await stored(store)).has(h(100))).toBe(true);
    expect(f.calls.filter((c) => c.startsWith('asc:'))).toEqual(['asc:1:100']);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/out of chain order/), expect.objectContaining({ count: 1, txHashes: [h(100)] }));
    f.calls.length = 0;
    await follower.step();
    expect(f.calls).toEqual(['desc:1:5']); // quiet again, no sweep until the interval passes
  });

  it('sweeps once at the first tip step after a restart that found the store caught up', async () => {
    const { f, store } = await caughtUp(5);
    f.calls.length = 0;
    const restarted = new Follower(f.provider, store, { reconcileIntervalMs: 3_600_000 });
    await restarted.step(); // start probe
    expect(f.calls).toEqual(['desc:1:5']);
    f.calls.length = 0;
    await restarted.step();
    expect(f.calls[0]).toBe('asc:1:100');
    f.calls.length = 0;
    await restarted.step();
    expect(f.calls).toEqual(['desc:1:5']);
  });

  it('does not sweep right after a backfill, which just listed everything', async () => {
    const f = fakeProvider();
    for (let i = 1; i <= 7; i++) f.items.push(h(i));
    const follower = new Follower(f.provider, new InMemoryCertificateStore(), { reconcileIntervalMs: 3_600_000 });
    for (let i = 0; i < 4; i++) await follower.step();
    f.calls.length = 0;
    await follower.step();
    expect(f.calls).toEqual(['desc:1:5']);
  });
});

describe('tip walk bounds and cache', () => {
  it('hands over to the backfill when the walk reaches its page bound, ingesting nothing out of order', async () => {
    const { f, store, follower } = await caughtUp(3, { tipCount: 2, maxTipPages: 2 });
    for (let i = 4; i <= 13; i++) f.items.push(h(i));
    const r = await follower.step();
    expect(r.atTip).toBe(false);
    expect(follower.getMode()).toBe('backfill');
    expect((await stored(store)).size).toBe(3);
    for (let i = 0; i < 6; i++) if ((await follower.step()).atTip) break;
    expect(await stored(store)).toEqual(new Set(Array.from({ length: 13 }, (_, i) => h(i + 1))));
    // positions fetched by the bounded walk are not fetched again
    expect(f.calls.filter((c) => c.startsWith('tx:'))).toHaveLength(13);
  });

  it('builds the event from the latest listing, caching only the position', async () => {
    const { f, store, follower } = await caughtUp(3);
    f.items.push(h(4));
    let fail = true;
    const realStore = store.upsertCertificate.bind(store);
    store.upsertCertificate = async (r: any) => {
      if (fail) {
        fail = false;
        throw new Error('database down');
      }
      return realStore(r);
    };
    await expect(follower.step()).rejects.toThrow('database down');
    f.calls.length = 0;
    await follower.step();
    expect((await stored(store)).has(h(4))).toBe(true);
    // the failed step's cache entry was evicted, so the position is fetched again
    expect(f.calls.filter((c) => c.startsWith('tx:'))).toEqual(['tx:04']);
  });
});
