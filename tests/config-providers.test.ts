import { demeterBaseUrl, loadConfig, parseProviders } from '../src/config';
import { buildProvider } from '../src/providers/build';
import { BlockfrostProvider } from '../src/providers/blockfrost';
import { FallbackProvider } from '../src/providers/fallback';
import { KoiosProvider } from '../src/providers/koios';

const all = {
  BLOCKFROST_PROJECT_ID: 'bfkey',
  BLOCKFROST_NETWORK: 'preprod',
  KOIOS_NETWORK: 'preprod',
  DEMETER_API_KEY: 'dmtrkey',
  DEMETER_NETWORK: 'preprod',
};

describe('PROVIDERS', () => {
  it('reads an ordered list, ignoring case and spaces', () => {
    expect(parseProviders(' Koios , demeter,blockfrost')).toEqual(['koios', 'demeter', 'blockfrost']);
    expect(parseProviders(undefined)).toBeUndefined();
    expect(parseProviders('')).toBeUndefined();
  });

  it('stops startup for an unknown name, an empty entry or a repeated name', () => {
    expect(() => parseProviders('koios,ogmios')).toThrow(/ogmios/);
    expect(() => parseProviders('koios,,demeter')).toThrow(/not one of/);
    expect(() => parseProviders('koios,Koios')).toThrow(/more than once/);
  });

  it('stops startup when PROVIDER and PROVIDERS are both set', () => {
    expect(() => loadConfig({ ...all, PROVIDER: 'koios', PROVIDERS: 'koios,demeter' })).toThrow(/PROVIDER and PROVIDERS/);
  });

  it('stops startup when a listed member lacks its settings, naming them', () => {
    expect(() => loadConfig({ PROVIDERS: 'koios,demeter', KOIOS_NETWORK: 'preprod', DEMETER_NETWORK: 'preprod' })).toThrow(/DEMETER_API_KEY/);
    expect(() => loadConfig({ PROVIDERS: 'koios,demeter', KOIOS_NETWORK: 'preprod', DEMETER_API_KEY: 'k' })).toThrow(/DEMETER_NETWORK/);
    expect(() => loadConfig({ PROVIDERS: 'blockfrost,koios', KOIOS_NETWORK: 'preprod', BLOCKFROST_NETWORK: 'preprod' })).toThrow(/BLOCKFROST_PROJECT_ID/);
    expect(() => loadConfig({ PROVIDERS: 'koios,blockfrost', BLOCKFROST_PROJECT_ID: 'k' })).toThrow(/KOIOS_NETWORK/);
  });

  it('stops startup when members are on different networks', () => {
    expect(() => loadConfig({ ...all, PROVIDERS: 'koios,demeter', DEMETER_NETWORK: 'mainnet' })).toThrow(/different networks.*KOIOS_NETWORK=preprod.*DEMETER_NETWORK=mainnet/);
    expect(() => loadConfig({ ...all, PROVIDERS: 'koios,blockfrost', BLOCKFROST_NETWORK: 'preview' })).toThrow(/different networks/);
  });

  it('does not require settings of members that are not listed', () => {
    const config = loadConfig({ PROVIDERS: 'koios,demeter', KOIOS_NETWORK: 'preprod', DEMETER_API_KEY: 'k', DEMETER_NETWORK: 'preprod' });
    expect(config.providers).toEqual(['koios', 'demeter']);
    expect(config.blockfrost).toBeUndefined();
  });

  it('derives the Demeter base URL from the network, and the override wins', () => {
    expect(demeterBaseUrl('preprod')).toBe('https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0');
    expect(loadConfig({ ...all, PROVIDERS: 'demeter,koios' }).demeter?.baseUrl).toBe('https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0');
    expect(loadConfig({ ...all, PROVIDERS: 'demeter,koios', DEMETER_NETWORK: 'mainnet', KOIOS_NETWORK: 'mainnet' }).demeter?.baseUrl).toBe(
      'https://cardano-mainnet.blockfrost-m1.dmtr.host/api/v0'
    );
    expect(loadConfig({ ...all, PROVIDERS: 'demeter,koios', DEMETER_BASE_URL: 'http://localhost:9/api' }).demeter?.baseUrl).toBe('http://localhost:9/api');
  });

  it('reads the failover settings with their defaults', () => {
    expect(loadConfig({ ...all, PROVIDERS: 'koios,demeter' }).failover).toEqual({ maxLagSeconds: 600, healthIntervalMs: 300_000, cooldownMs: 300_000 });
    expect(
      loadConfig({ ...all, PROVIDERS: 'koios,demeter', PROVIDER_MAX_LAG_SECONDS: '60', PROVIDER_HEALTH_INTERVAL_MS: '1000', PROVIDER_COOLDOWN_MS: '2000' }).failover
    ).toEqual({ maxLagSeconds: 60, healthIntervalMs: 1000, cooldownMs: 2000 });
  });
});

describe('PROVIDER alone', () => {
  it('gives the settings and the provider it gave before', () => {
    const config = loadConfig({ PROVIDER: 'koios', BLOCKFROST_NETWORK: 'preprod', KOIOS_PAGE_SIZE: '40', KOIOS_RATE_LIMIT: '3' });
    expect(config.providers).toBeUndefined();
    expect(config.failover).toBeUndefined();
    expect(config.demeter).toBeUndefined();
    expect(config.koios).toMatchObject({ network: 'preprod', pageSize: 40, rateLimitPerSecond: 3 });
    const built = buildProvider(config)!;
    expect(built.provider).toBeInstanceOf(KoiosProvider);
    expect(built.checkpointKey).toBe('koios');
  });

  it('builds the Blockfrost provider, or nothing without its settings', () => {
    const built = buildProvider(loadConfig({ BLOCKFROST_PROJECT_ID: 'k', BLOCKFROST_NETWORK: 'preview', BLOCKFROST_START_HEIGHT: '7' }))!;
    expect(built.provider).toBeInstanceOf(BlockfrostProvider);
    expect(built.provider.name).toBe('blockfrost');
    expect(built.checkpointKey).toBe('blockfrost');
    expect(built.startHeight).toBe(7);
    expect(buildProvider(loadConfig({}))).toBeUndefined();
  });
});

describe('buildProvider with PROVIDERS', () => {
  it('builds a fallback whose checkpoint key does not depend on the order', () => {
    const a = buildProvider(loadConfig({ ...all, PROVIDERS: 'koios,demeter,blockfrost' }))!;
    const b = buildProvider(loadConfig({ ...all, PROVIDERS: 'blockfrost,koios,demeter' }))!;
    expect(a.provider).toBeInstanceOf(FallbackProvider);
    expect(a.checkpointKey).toBe(b.checkpointKey);
    expect(a.members).toEqual(['koios', 'demeter', 'blockfrost']);
    expect(a.provider.name).toBe('koios');
    expect(b.provider.name).toBe('blockfrost');
  });

  it('builds the member itself when only one is named, so nothing changes for it', () => {
    const built = buildProvider(loadConfig({ ...all, PROVIDERS: 'demeter' }))!;
    expect(built.provider).toBeInstanceOf(BlockfrostProvider);
    expect(built.provider.name).toBe('demeter');
    expect(built.checkpointKey).toBe('demeter');
  });

  it('sends the Demeter key as project_id to the derived URL, and names Demeter settings in its messages', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const real = global.fetch;
    global.fetch = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), headers: init?.headers as Record<string, string> });
      return new Response('{"message":"pagination scan limit exceeded"}', { status: 400 });
    }) as typeof fetch;
    try {
      const warn = jest.fn();
      const built = buildProvider(loadConfig({ ...all, PROVIDERS: 'demeter', DEMETER_PAGE_SIZE: '500' }), warn)!;
      expect(warn.mock.calls[0][0]).toMatch(/Demeter page size 500.*DEMETER_PAGE_SIZE/);
      await expect(built.provider.listPage(31, 'asc', 100)).rejects.toThrow(/Demeter error 400.*DEMETER_PAGE_SIZE/);
      expect(seen[0].url).toBe('https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0/metadata/txs/labels/867?order=asc&page=31&count=100');
      expect(seen[0].headers).toEqual({ project_id: 'dmtrkey' });
    } finally {
      global.fetch = real;
    }
  });
});
