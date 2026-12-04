import { KoiosProvider } from '../src/providers/koios';
import { TxNotFoundError } from '../src/providers/provider';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';
import { fakeKoios } from './helpers/fake-koios';

const hash = (i: number) => i.toString(16).padStart(64, '0');

describe('KoiosProvider over a stubbed Koios', () => {
  const realFetch = global.fetch;
  let k: ReturnType<typeof fakeKoios>;
  let provider: KoiosProvider;

  const add = (i: number, json: unknown | null = { n: i }, height = 1000 + i, index = 0) =>
    k.add({ hash: hash(i), height, slot: height * 20, index, json });

  beforeEach(() => {
    k = fakeKoios({ [hash(900).slice(0, 56)]: { type: 'sig', keyHash: 'aa' } });
    global.fetch = k.stub;
    provider = new KoiosProvider({ network: 'preprod', metadataKey: 867, pageSize: 3, rateLimitPerSecond: 1000 });
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  it('lists oldest first with payloads and block indexes batched into one request each', async () => {
    for (let i = 1; i <= 5; i++) add(i);
    const items = await provider.listPage(1, 'asc', 3);
    expect(items.map((i) => i.txHash)).toEqual([1, 2, 3].map(hash));
    expect(items[0]).toEqual({ txHash: hash(1), metadataKey: 867, payload: { n: 1 }, blockHeight: 1001, slot: 20020, blockIndex: 0 });
    expect(k.requests).toEqual([
      'GET /tx_by_metalabel?_label=867&order=block_height.asc,tx_hash.asc&limit=4&offset=0',
      'POST /tx_info',
      'POST /tx_metadata',
    ]);
  });

  it('lists newest first and pages by offset', async () => {
    for (let i = 1; i <= 5; i++) add(i);
    expect((await provider.listPage(1, 'desc', 3)).map((i) => i.txHash)).toEqual([5, 4, 3].map(hash));
    expect((await provider.listPage(2, 'desc', 3)).map((i) => i.txHash)).toEqual([2, 1].map(hash));
    expect(k.requests).toContain('GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=5&offset=2');
  });

  it('returns an empty page past the end without asking for payloads', async () => {
    add(1);
    expect(await provider.listPage(5, 'asc', 3)).toEqual([]);
    expect(k.requests).toHaveLength(1);
  });

  it('maps NULL metadata to a null payload', async () => {
    add(1, null);
    add(2);
    const items = await provider.listPage(1, 'asc', 3);
    expect(items.map((i) => i.payload)).toEqual([null, { n: 2 }]);
  });

  it('orders transactions that share a block by their index in the block', async () => {
    // tx_hash order is 1, 2, 3 but the block holds them as 3, 1, 2
    add(1, { n: 1 }, 2000, 1);
    add(2, { n: 2 }, 2000, 2);
    add(3, { n: 3 }, 2000, 0);
    expect((await provider.listPage(1, 'asc', 3)).map((i) => i.txHash)).toEqual([3, 1, 2].map(hash));
    expect((await provider.listPage(1, 'desc', 3)).map((i) => i.txHash)).toEqual([2, 1, 3].map(hash));
  });

  it('asks only for payloads of items the caller does not know, and for nothing when all are known', async () => {
    for (let i = 1; i <= 3; i++) add(i);
    const some = await provider.listPage(1, 'asc', 3, async () => new Set([hash(1), hash(2)]));
    expect(some.map((i) => i.payload)).toEqual([null, null, { n: 3 }]);
    expect(some.map((i) => !!i.skipped)).toEqual([true, true, false]);
    expect(k.requests.filter((r) => r.startsWith('POST /tx_metadata'))).toHaveLength(1);
    k.requests.length = 0;
    await provider.listPage(1, 'asc', 3, async (h) => new Set(h));
    expect(k.requests).toHaveLength(1);
  });

  it('carries block height and slot on each listed item, and fetchTx always asks tx_info', async () => {
    add(1);
    const [item] = await provider.listPage(1, 'asc', 1);
    expect(item).toMatchObject({ blockHeight: 1001, slot: 20020, blockIndex: 0 });
    k.requests.length = 0;
    expect(await provider.fetchTx(hash(1))).toEqual({ txHash: hash(1), blockHeight: 1001, slot: 20020, blockIndex: 0 });
    expect(k.requests).toEqual(['POST /tx_info']);
    k.chain.length = 0;
    await expect(provider.fetchTx(hash(1))).rejects.toBeInstanceOf(TxNotFoundError);
  });

  it('reports the tip from /tip', async () => {
    add(1);
    add(2);
    expect(await provider.getTip()).toEqual({ height: 1002, slot: 20040 });
    k.failures.push(500);
    await expect(provider.getTip()).rejects.toMatchObject({ status: 500 });
  });

  it('asks tx_info once per page for new items only, and not at all when all are known', async () => {
    for (let i = 1; i <= 3; i++) add(i, { n: i }, 1000 + i, i);
    const items = await provider.listPage(1, 'asc', 3, async () => new Set([hash(1)]));
    expect(items.map((i) => i.blockIndex)).toEqual([undefined, 2, 3]);
    expect(k.requests.filter((r) => r === 'POST /tx_info')).toHaveLength(1);
    k.requests.length = 0;
    await provider.listPage(1, 'asc', 3, async (h) => new Set(h));
    expect(k.requests).toHaveLength(1);
  });

  it('throws TxNotFoundError for an unknown transaction and a plain error otherwise', async () => {
    await expect(provider.fetchTx(hash(77))).rejects.toBeInstanceOf(TxNotFoundError);
    k.failures.push(500);
    await expect(provider.fetchTx(hash(77))).rejects.toMatchObject({ status: 500 });
    k.failures.push(429);
    await expect(provider.listPage(1, 'asc', 3)).rejects.toMatchObject({ status: 429 });
  });

  it('returns a native script as cardano-cli JSON, and null for an unknown one', async () => {
    expect(await provider.fetchNativeScript(hash(900).slice(0, 56))).toEqual({ type: 'sig', keyHash: 'aa' });
    expect(await provider.fetchNativeScript('11'.repeat(28))).toBeNull();
  });

  it('sends a bearer token only when a key is set', async () => {
    add(1);
    await provider.listPage(1, 'asc', 3);
    expect(k.headers[0].get('authorization')).toBeNull();
    const keyed = new KoiosProvider({ network: 'preprod', metadataKey: 867, apiKey: 'secret', rateLimitPerSecond: 1000 });
    await keyed.listPage(1, 'asc', 3);
    expect(k.headers[k.headers.length - 1].get('authorization')).toBe('Bearer secret');
  });

  it('honours a base URL override and clamps the page size with a warning', async () => {
    const warn = jest.fn();
    const p = new KoiosProvider({ network: 'mainnet', metadataKey: 867, pageSize: 5000, warn });
    expect(p.getPageSize()).toBe(998);
    expect(warn).toHaveBeenCalledTimes(1);
    const seen: string[] = [];
    global.fetch = (async (u: unknown) => {
      seen.push(String(u));
      return new Response('[]');
    }) as typeof fetch;
    await new KoiosProvider({ network: 'mainnet', metadataKey: 867, baseUrl: 'http://koios.local/api/v1/', rateLimitPerSecond: 1000 }).listPage(1, 'asc', 3);
    expect(seen[0]).toMatch(/^http:\/\/koios\.local\/api\/v1\/tx_by_metalabel\?/);
  });

  it('paces requests by the rate limit', async () => {
    add(1);
    const slow = new KoiosProvider({ network: 'preprod', metadataKey: 867, rateLimitPerSecond: 20 });
    const start = Date.now();
    await slow.listPage(1, 'asc', 3); // two requests, 50 ms each
    expect(Date.now() - start).toBeGreaterThanOrEqual(90);
  });
});

describe('KoiosProvider robustness', () => {
  const realFetch = global.fetch;
  let k: ReturnType<typeof fakeKoios>;
  let provider: KoiosProvider;
  const add = (i: number, json: unknown | null = { n: i }, height = 1000 + i, index = 0) => k.add({ hash: hash(i), height, slot: height * 20, index, json });
  const mk = (pageSize = 50) => new KoiosProvider({ network: 'preprod', metadataKey: 867, pageSize, rateLimitPerSecond: 1000 });
  beforeEach(() => {
    k = fakeKoios();
    global.fetch = k.stub;
    provider = mk();
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  it('fails, instead of storing a null payload, when tx_metadata has no row for a new hash', async () => {
    add(1);
    k.lagging.add(hash(1));
    await expect(provider.listPage(1, 'asc', 3)).rejects.toMatchObject({ status: 503 });
    k.lagging.clear();
    expect((await provider.listPage(1, 'asc', 3))[0].payload).toEqual({ n: 1 });
  });

  it('fails when tx_info leaves out a hash of a tied block', async () => {
    add(1, { n: 1 }, 2000, 1);
    add(2, { n: 2 }, 2000, 0);
    k.lagging.add(hash(2));
    await expect(provider.listPage(1, 'asc', 3)).rejects.toMatchObject({ status: 503 });
  });

  it.each([2, 3, 4])('lists (height, block index) order across pages in both directions with page size %i', async (size) => {
    // block 2000 holds hashes in the opposite order to its block index
    add(9, { n: 9 }, 1999, 0);
    add(1, { n: 1 }, 2000, 3);
    add(2, { n: 2 }, 2000, 2);
    add(3, { n: 3 }, 2000, 1);
    add(4, { n: 4 }, 2000, 0);
    add(8, { n: 8 }, 2001, 0);
    const expected = [9, 4, 3, 2, 1, 8].map(hash);
    const p = mk(size);
    for (const order of ['asc', 'desc'] as const) {
      const all: string[] = [];
      for (let page = 1; page <= 6; page++) all.push(...(await p.listPage(page, order, size)).map((i) => i.txHash));
      expect(all).toEqual(order === 'asc' ? expected : [...expected].reverse());
    }
  });

  it('clamps the page size to 998 so the lookahead rows fit in 1000, naming the variable', () => {
    const warn = jest.fn();
    const p = new KoiosProvider({ network: 'preprod', metadataKey: 867, pageSize: 999, warn });
    expect(p.getPageSize()).toBe(998);
    expect(warn.mock.calls[0][0]).toMatch(/998.*KOIOS_PAGE_SIZE/);
  });

  it('serves the order of a split block from memory on the next poll', async () => {
    // newest five are 5 single blocks' worth; the 5th and 6th newest share block 2000
    add(1, { n: 1 }, 1990, 0);
    k.add({ hash: 'ff' + hash(2).slice(2), height: 2000, slot: 1, index: 0, json: { n: 2 } });
    k.add({ hash: '00' + hash(3).slice(2), height: 2000, slot: 1, index: 1, json: { n: 3 } });
    for (let i = 4; i <= 7; i++) add(i, { n: i }, 2000 + i, 0);
    const known = async (h: string[]) => new Set(h);
    const first = await provider.listPage(1, 'desc', 5, known);
    expect(first).toHaveLength(5);
    expect(k.requests.some((r) => r.includes('block_height=eq.2000'))).toBe(true);
    k.requests.length = 0;
    await provider.listPage(1, 'desc', 5, known);
    expect(k.requests).toHaveLength(1);
  });

  it('splits every POST into at most 50 hashes', async () => {
    for (let i = 1; i <= 120; i++) add(i, { n: i }, 1000 + i);
    const items = await mk(120).listPage(1, 'asc', 120);
    expect(items).toHaveLength(120);
    expect(k.requests.filter((r) => r === 'POST /tx_metadata')).toHaveLength(3);
  });

  it('fails on a listing that is not an array, and passes an AbortSignal timeout', async () => {
    const seen: (AbortSignal | null | undefined)[] = [];
    global.fetch = (async (_u: unknown, init?: RequestInit) => {
      seen.push(init?.signal);
      return new Response('{"message":"x"}');
    }) as typeof fetch;
    await expect(provider.listPage(1, 'asc', 3)).rejects.toThrow(/array/);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });

  it('waits out the backoff after a 429 before the next request', async () => {
    const p = new KoiosProvider({ network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000, rateLimitBackoffMs: 120 });
    k.failures.push(429);
    await expect(p.listPage(1, 'asc', 3)).rejects.toMatchObject({ status: 429 });
    const start = Date.now();
    await p.listPage(1, 'asc', 3);
    expect(Date.now() - start).toBeGreaterThanOrEqual(100);
  });
});

describe('Follower driven through the Koios provider', () => {
  const realFetch = global.fetch;
  let k: ReturnType<typeof fakeKoios>;
  let store: InMemoryCertificateStore;
  let provider: KoiosProvider;

  const add = (i: number, json: unknown | null = { n: i }) => k.add({ hash: hash(i), height: 1000 + i, slot: (1000 + i) * 20, index: 0, json });
  const follower = () => new Follower(provider, store, { reconcileIntervalMs: 0 });

  beforeEach(() => {
    k = fakeKoios();
    global.fetch = k.stub;
    store = new InMemoryCertificateStore();
    provider = new KoiosProvider({ network: 'preprod', metadataKey: 867, pageSize: 3, rateLimitPerSecond: 1000 });
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  async function backfilled(count: number) {
    for (let i = 1; i <= count; i++) add(i);
    const f = follower();
    for (let guard = 0; guard < 20; guard++) if ((await f.step()).atTip) break;
    k.requests.length = 0;
    return f;
  }

  it('backfills oldest first and stores every item, a NULL rendering as unparsed', async () => {
    for (let i = 1; i <= 7; i++) add(i, i === 4 ? null : { n: i });
    const f = follower();
    for (let guard = 0; guard < 20; guard++) if ((await f.step()).atTip) break;
    const records = await store.getCertificates();
    expect(records.map((r) => r.txHash)).toEqual([1, 2, 3, 4, 5, 6, 7].map(hash));
    expect(records.find((r) => r.txHash === hash(4))?.status).toBe('unparsed');
    expect(records.find((r) => r.txHash === hash(4))?.blockHeight).toBe(1004);
    // positions come from the listing and one batched tx_info per page: no per-item request
    expect(k.requests.filter((r) => r.includes('/tx_info'))).toHaveLength(3);
  });

  it('makes exactly one request for a quiet tip poll', async () => {
    const f = await backfilled(7);
    for (let i = 0; i < 3; i++) await f.step();
    expect(k.requests).toEqual(Array(3).fill('GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=6&offset=0'));
  });

  it('ingests a new item at the tip with one payload and one tx_info request', async () => {
    const f = await backfilled(7);
    add(8);
    const r = await f.step();
    expect(r.ingested).toBe(1);
    expect(k.requests.filter((q) => q.startsWith('POST'))).toEqual(['POST /tx_info', 'POST /tx_metadata']);
    expect((await store.getCertificates()).map((c) => c.txHash)).toContain(hash(8));
    k.requests.length = 0;
    await f.step();
    expect(k.requests).toHaveLength(1);
  });

  it('resumes at the tip without a backfill when the store holds the newest item', async () => {
    await backfilled(7);
    const again = new Follower(provider, store, { reconcileIntervalMs: 0 });
    k.requests.length = 0;
    expect((await again.step()).atTip).toBe(true);
    expect(k.requests).toHaveLength(1);
  });

  it('switching providers backfills without fetching payloads for stored transactions', async () => {
    await backfilled(7);
    add(8);
    // a store that already holds items 1..7 from another provider, and a fresh follower with no usable newest match
    const fresh = new Follower(provider, store, { reconcileIntervalMs: 0 });
    for (let guard = 0; guard < 20; guard++) if ((await fresh.step()).atTip) break;
    const payloadRequests = k.requests.filter((q) => q.startsWith('POST /tx_metadata'));
    // the start probe loads no payloads; only the page holding item 8 does, and the seven stored items cost none
    expect(payloadRequests).toHaveLength(1);
    expect((await store.getCertificates()).map((c) => c.txHash)).toContain(hash(8));
  });

  it('finds a registration the tip walk missed with the sweep', async () => {
    const f = new Follower(provider, store, { reconcileIntervalMs: 1, sweepCount: 3, now: (() => { let t = 0; return () => (t += 10); })() });
    for (let i = 1; i <= 7; i++) if (i !== 3) add(i);
    for (let guard = 0; guard < 20; guard++) if ((await f.step()).atTip) break;
    add(3);
    await f.step();
    expect((await store.getCertificates()).map((c) => c.txHash)).toContain(hash(3));
  });

  it.each([
    ['page boundary inside a block, ascending', 2, 'asc'],
    ['page boundary inside a block, newest first', 2, 'desc'],
  ] as const)('keeps two registrations of one block in chain order: %s', async (_name, size, order) => {
    // hash order is the reverse of block order, and page size 2 splits the block
    k.add({ hash: hash(7), height: 999, slot: 1, index: 0, json: { n: 7 } });
    k.add({ hash: 'ff' + hash(1).slice(2), height: 1000, slot: 2, index: 0, json: { n: 1 } });
    k.add({ hash: '00' + hash(2).slice(2), height: 1000, slot: 2, index: 1, json: { n: 2 } });
    const p = new KoiosProvider({ network: 'preprod', metadataKey: 867, pageSize: size, rateLimitPerSecond: 1000 });
    const f = new Follower(p, store, { reconcileIntervalMs: 0 });
    if (order === 'desc') {
      // already at the tip with the oldest item, then the block arrives
      k.chain.splice(1, 2);
      for (let g = 0; g < 10; g++) if ((await f.step()).atTip) break;
      k.add({ hash: 'ff' + hash(1).slice(2), height: 1000, slot: 2, index: 0, json: { n: 1 } });
      k.add({ hash: '00' + hash(2).slice(2), height: 1000, slot: 2, index: 1, json: { n: 2 } });
      k.add({ hash: hash(8), height: 1001, slot: 3, index: 0, json: { n: 8 } });
      k.add({ hash: hash(9), height: 1001, slot: 3, index: 1, json: { n: 9 } });
      await f.step();
    } else {
      for (let g = 0; g < 10; g++) if ((await f.step()).atTip) break;
    }
    const records = await store.getCertificates();
    const order1 = records.map((r) => r.txHash);
    expect(order1.indexOf('ff' + hash(1).slice(2))).toBeLessThan(order1.indexOf('00' + hash(2).slice(2)));
  });
});
