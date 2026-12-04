import { BlockfrostProvider } from '../src/providers/blockfrost';

describe('BlockfrostProvider against a Blockfrost-compatible API', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const stub = (status: number, body: unknown, seen: string[] = []) => {
    global.fetch = (async (u: unknown) => {
      seen.push(String(u));
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return seen;
  };
  const make = (baseUrl?: string) => new BlockfrostProvider({ projectId: 'k', network: 'preprod', metadataKey: 867, baseUrl, rateLimitPerSecond: 1000 });

  it('treats a 404 on a listing page past the first as an empty page', async () => {
    stub(404, { status_code: 404, error: 'Not Found' });
    expect(await make().listPage(9, 'asc', 50)).toEqual([]);
  });

  it('fails loudly on a 404 for page 1, which means a wrong base URL', async () => {
    stub(404, { status_code: 404, error: 'Not Found' });
    await expect(make().listPage(1, 'asc', 50)).rejects.toMatchObject({ status: 404 });
  });

  it('still throws on other listing errors, and explains the scan limit', async () => {
    stub(500, { error: 'x' });
    await expect(make().listPage(1, 'asc', 50)).rejects.toMatchObject({ status: 500 });
    stub(400, { error: 'Bad Request', message: 'pagination scan limit exceeded, reduce page number or count' });
    await expect(make().listPage(61, 'asc', 50)).rejects.toThrow(/scan limit.*BLOCKFROST_PAGE_SIZE/);
  });

  it('uses a base URL override, without a trailing slash', async () => {
    const seen = stub(200, []);
    await make('https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0/').listPage(1, 'asc', 50);
    expect(seen[0]).toBe('https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0/metadata/txs/labels/867?order=asc&page=1&count=50');
  });

  it('defaults to blockfrost.io', async () => {
    const seen = stub(200, []);
    await make().listPage(1, 'asc', 50);
    expect(seen[0]).toMatch(/^https:\/\/cardano-preprod\.blockfrost\.io\/api\/v0\//);
  });
});
