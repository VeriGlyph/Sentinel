import { BlockfrostProvider, MAX_PAGE_SIZE } from '../src/providers/blockfrost';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';

const BASE = 'https://cardano-mainnet.blockfrost.io/api/v0';
const hash = (i: number) => i.toString(16).padStart(64, '0');

interface Chain {
  items: { tx_hash: string; json_metadata: unknown; label: string }[];
  height: Map<string, number>;
}

/** A Blockfrost that answers the label listing and /txs/{hash}, and records every request path. */
function fakeBlockfrost() {
  const chain: Chain = { items: [], height: new Map() };
  const requests: string[] = [];
  const add = (i: number, json: unknown = { n: i }) => {
    chain.items.push({ tx_hash: hash(i), json_metadata: json, label: '867' });
    chain.height.set(hash(i), 1000 + i);
  };
  const stub = (async (input: unknown) => {
    const url = String(input);
    requests.push(url.slice(BASE.length));
    const list = url.match(/\/metadata\/txs\/labels\/867\?order=(asc|desc)&page=(\d+)&count=(\d+)$/);
    if (list) {
      const [, order, page, count] = list;
      const all = order === 'asc' ? chain.items : [...chain.items].reverse();
      const from = (Number(page) - 1) * Number(count);
      return new Response(JSON.stringify(all.slice(from, from + Number(count))), { status: 200 });
    }
    if (url.endsWith('/blocks/latest')) return new Response(JSON.stringify({ hash: 'b', height: 4242, slot: 99999 }), { status: 200 });
    const tx = url.match(/\/txs\/([0-9a-f]{64})$/);
    if (tx && chain.height.has(tx[1])) {
      const height = chain.height.get(tx[1])!;
      return new Response(JSON.stringify({ hash: tx[1], block: 'b', block_height: height, slot: height * 20, index: 3 }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { chain, requests, add, stub };
}

const lists = (r: string[]) => r.filter((p) => p.startsWith('/metadata'));
const txs = (r: string[]) => r.filter((p) => p.startsWith('/txs/'));

describe('Follower over a stubbed Blockfrost', () => {
  const realFetch = global.fetch;
  let bf: ReturnType<typeof fakeBlockfrost>;
  let store: InMemoryCertificateStore;
  let provider: BlockfrostProvider;
  let saved: { cursor?: number; lastTxHash?: string }[];

  const follower = (opts: { startHeight?: number; checkpoint?: { cursor: number } } = {}) =>
    new Follower(
      provider,
      store,
      { startHeight: opts.startHeight, saveCheckpoint: async (cp) => void saved.push({ ...cp }) },
      opts.checkpoint
    );

  beforeEach(() => {
    bf = fakeBlockfrost();
    global.fetch = bf.stub;
    store = new InMemoryCertificateStore();
    provider = new BlockfrostProvider({ projectId: 'p', network: 'mainnet', metadataKey: 867, pageSize: 3, rateLimitPerSecond: 1000 });
    saved = [];
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  async function backfilled(count: number) {
    for (let i = 1; i <= count; i++) bf.add(i);
    const f = follower();
    for (let guard = 0; guard < 20; guard++) {
      const r = await f.step();
      if (r.atTip) break;
    }
    bf.requests.length = 0;
    return f;
  }

  it('backfills oldest first from page 1 and then reports the tip', async () => {
    for (let i = 1; i <= 7; i++) bf.add(i);
    const f = follower();
    const atTip: boolean[] = [];
    for (let i = 0; i < 4; i++) atTip.push((await f.step()).atTip);
    expect(atTip).toEqual([false, false, true, true]);
    expect((await store.getCertificates()).map((r) => r.txHash)).toEqual([1, 2, 3, 4, 5, 6, 7].map(hash));
    // the start probe, three asc pages (3, 3, 1 items), then a one-request tip poll
    expect(bf.requests.filter((p) => p.includes('order=asc'))).toEqual([
      '/metadata/txs/labels/867?order=asc&page=1&count=3',
      '/metadata/txs/labels/867?order=asc&page=2&count=3',
      '/metadata/txs/labels/867?order=asc&page=3&count=3',
    ]);
    expect(txs(bf.requests)).toHaveLength(7);
    expect(saved[saved.length - 1].cursor).toBe(3);
  });

  it('makes exactly one request for a quiet tip poll', async () => {
    const f = await backfilled(7);
    for (let i = 0; i < 3; i++) {
      const r = await f.step();
      expect(r).toEqual({ atTip: true, listed: 5, ingested: 0 });
    }
    expect(bf.requests).toEqual(Array(3).fill('/metadata/txs/labels/867?order=desc&page=1&count=5'));
  });

  it('costs the probe, one confirming page and one /txs per new item, ingested oldest first', async () => {
    const f = await backfilled(7);
    bf.add(8);
    bf.add(9);
    bf.add(10);
    const r = await f.step();
    expect(r.ingested).toBe(3);
    // the page holding the new items, then one whole page of known ones that ends the walk
    expect(lists(bf.requests)).toHaveLength(2);
    expect(txs(bf.requests)).toEqual([10, 9, 8].map((i) => `/txs/${hash(i)}`));
    expect((await store.getCertificates()).slice(-3).map((c) => c.txHash)).toEqual([8, 9, 10].map(hash));
    bf.requests.length = 0;
    await f.step();
    expect(bf.requests).toHaveLength(1);
  });

  it('reads further desc pages until a whole page is known, and fetches each tx once', async () => {
    const f = await backfilled(4);
    for (let i = 5; i <= 15; i++) bf.add(i);
    const r = await f.step();
    expect(r.ingested).toBe(11);
    expect(lists(bf.requests)).toHaveLength(4);
    expect(new Set(txs(bf.requests)).size).toBe(11);
    expect(txs(bf.requests)).toHaveLength(11);
    expect((await store.getCertificates()).map((c) => c.txHash)).toEqual(Array.from({ length: 15 }, (_, i) => hash(i + 1)));
  });

  it('resumes at the tip after a restart when the store is caught up, even with a reset checkpoint', async () => {
    await backfilled(7);
    const restarted = follower({ checkpoint: { cursor: 1 } });
    const r = await restarted.step();
    expect(r.atTip).toBe(true);
    expect(bf.requests).toEqual(['/metadata/txs/labels/867?order=desc&page=1&count=5']);
    expect(restarted.getMode()).toBe('tip');
  });

  it('restarts the backfill at page 1 after a restart when the store is behind, without refetching stored items', async () => {
    for (let i = 1; i <= 7; i++) bf.add(i);
    const first = follower();
    await first.step(); // start probe, then page 1
    await first.step(); // page 2
    expect(saved[saved.length - 1].cursor).toBe(3);
    expect((await store.getCertificates()).length).toBe(6);
    bf.requests.length = 0;
    const second = follower({ checkpoint: { cursor: 3 } });
    await second.step(); // page 1 of the listing, everything on it stored
    expect(bf.requests).toEqual([
      '/metadata/txs/labels/867?order=desc&page=1&count=5',
      '/metadata/txs/labels/867?order=asc&page=1&count=3',
    ]);
    for (let i = 0; i < 3; i++) await second.step();
    expect(txs(bf.requests)).toEqual([`/txs/${hash(7)}`]);
    expect((await store.getCertificates()).length).toBe(7);
  });

  it('stores a null-metadata item as unparsed once and does not walk past it again', async () => {
    const f = await backfilled(5);
    bf.add(6, null);
    const r = await f.step();
    expect(r.ingested).toBe(1);
    expect(txs(bf.requests)).toEqual([`/txs/${hash(6)}`]);
    const rec = (await store.getCertificates({ txHash: hash(6) }))[0];
    expect(rec.status).toBe('unparsed');
    expect(rec.validationErrors).toEqual(['metadata has no JSON rendering (the provider returned null)']);
    bf.requests.length = 0;
    await f.step();
    await f.step();
    expect(bf.requests).toHaveLength(2);
    expect(txs(bf.requests)).toHaveLength(0);
  });

  it('advances past a full backfill page made of null-metadata items', async () => {
    for (let i = 1; i <= 3; i++) bf.add(i, null);
    bf.add(4);
    const f = follower();
    await f.step(); // start probe, then page 1 holds only null-metadata items
    expect(saved[0].cursor).toBe(2);
    expect((await store.getCertificates()).map((c) => c.status)).toEqual(['unparsed', 'unparsed', 'unparsed']);
    const r = await f.step();
    expect(r.atTip).toBe(true);
    expect((await store.getCertificates()).length).toBe(4);
  });

  it('advances past a full backfill page whose items are all stored', async () => {
    await backfilled(7);
    const f = follower({ checkpoint: { cursor: 1 } });
    // force the backfill path by making the newest item unknown
    bf.add(8);
    await f.step();
    expect(f.getMode()).toBe('backfill');
    bf.requests.length = 0;
    const r = await f.step();
    expect(r.atTip).toBe(false);
    expect(txs(bf.requests)).toHaveLength(0);
    expect(saved[saved.length - 1].cursor).toBe(3);
  });

  it('remembers items below startHeight and does not refetch them', async () => {
    for (let i = 1; i <= 5; i++) bf.add(i); // heights 1001 to 1005
    const f = follower({ startHeight: 1004 });
    for (let i = 0; i < 4; i++) await f.step();
    expect((await store.getCertificates()).map((c) => c.txHash)).toEqual([hash(4), hash(5)]);
    expect(txs(bf.requests)).toHaveLength(5);
    bf.requests.length = 0;
    await f.step();
    await f.step();
    expect(bf.requests).toEqual(Array(2).fill('/metadata/txs/labels/867?order=desc&page=1&count=5'));
  });

  it('stops the tip walk at a below-startHeight item instead of walking all history', async () => {
    for (let i = 1; i <= 5; i++) bf.add(i);
    const f = follower({ startHeight: 1006 }); // everything is below the start
    for (let i = 0; i < 4; i++) await f.step();
    expect(await store.getCertificates()).toHaveLength(0);
    bf.requests.length = 0;
    await f.step();
    expect(bf.requests).toHaveLength(1);
  });
});

describe('BlockfrostProvider page size', () => {
  it('clamps a page size above the maximum and warns', () => {
    const warn = jest.fn();
    const provider = new BlockfrostProvider({ projectId: 'p', network: 'mainnet', metadataKey: 867, pageSize: 250, warn });
    expect(MAX_PAGE_SIZE).toBe(100);
    expect(provider.getPageSize()).toBe(100);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/250.*maximum of 100/);
  });

  it('keeps a page size within the maximum without a warning', () => {
    const warn = jest.fn();
    expect(new BlockfrostProvider({ projectId: 'p', network: 'mainnet', metadataKey: 867, pageSize: 100, warn }).getPageSize()).toBe(100);
    expect(new BlockfrostProvider({ projectId: 'p', network: 'mainnet', metadataKey: 867, warn }).getPageSize()).toBe(50);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('BlockfrostProvider position and tip', () => {
  it('fetchTx carries the in-block index, the listing carries no position, and getTip reads /blocks/latest', async () => {
    const realFetch = global.fetch;
    const bf = fakeBlockfrost();
    bf.add(1);
    global.fetch = bf.stub;
    try {
      const p = new BlockfrostProvider({ projectId: 'p', network: 'mainnet', metadataKey: 867, rateLimitPerSecond: 1000 });
      expect(await p.fetchTx(hash(1))).toEqual({ txHash: hash(1), blockHeight: 1001, slot: 20020, blockIndex: 3 });
      const [item] = await p.listPage(1, 'asc', 5);
      expect(item.blockHeight).toBeUndefined();
      expect(item.slot).toBeUndefined();
      expect(item.blockIndex).toBeUndefined();
      expect(await p.getTip()).toEqual({ height: 4242, slot: 99999 });
    } finally {
      global.fetch = realFetch;
    }
  });
});
