import { BlockfrostProvider } from '../src/providers/blockfrost';
import { FallbackProvider } from '../src/providers/fallback';
import { LabelItem, ProviderClient } from '../src/providers/provider';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

const tip = { height: 10, slot: 200 };
const provider = (backoff = 5, name: 'blockfrost' | 'demeter' = 'blockfrost') =>
  new BlockfrostProvider({ name, projectId: 'k', network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000, rateLimitBackoffMs: backoff });

/** Answers with the given statuses in turn, then 200 with the tip. */
function script(statuses: number[], headers: Record<string, string> = {}) {
  const times: number[] = [];
  global.fetch = (async () => {
    times.push(Date.now());
    const s = statuses.shift();
    if (s) return new Response('slow down', { status: s, headers });
    return new Response(JSON.stringify(tip), { status: 200 });
  }) as typeof fetch;
  return times;
}

describe('Blockfrost 429 backoff', () => {
  it('retries a 429 and returns the next answer', async () => {
    const times = script([429]);
    expect(await provider().getTip()).toMatchObject({ height: 10, slot: 200 });
    expect(times.length).toBe(2);
  });

  it('backs off exponentially without Retry-After', async () => {
    const times = script([429, 429, 429]);
    await provider(20).getTip();
    expect(times.length).toBe(4);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(18);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(36);
    expect(times[3] - times[2]).toBeGreaterThanOrEqual(72);
  });

  it('honours Retry-After, in seconds', async () => {
    const times = script([429], { 'retry-after': '0.15' });
    await provider(5).getTip();
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(140);
  });

  it('throws the 429 after six retries', async () => {
    const times = script(Array(10).fill(429));
    await expect(provider(1).getTip()).rejects.toMatchObject({ status: 429 });
    expect(times.length).toBe(7);
  });

  it('throws at once when Retry-After asks for a wait longer than a minute', async () => {
    const times = script([429], { 'retry-after': '120' });
    await expect(provider().getTip()).rejects.toMatchObject({ status: 429 });
    expect(times.length).toBe(1);
  });

  it('does not retry other errors', async () => {
    const times = script([500]);
    await expect(provider().getTip()).rejects.toMatchObject({ status: 500 });
    expect(times.length).toBe(1);
  });

  it('after the retries are used up the next member takes the poll', async () => {
    const urls: string[] = [];
    global.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return new Response('', { status: 429 });
    }) as typeof fetch;
    const demeter = provider(1, 'demeter');
    const served: string[] = [];
    const second: ProviderClient = {
      name: 'koios',
      getPageSize: () => 50,
      getTip: async () => tip,
      listPage: async (page): Promise<LabelItem[]> => {
        served.push(`list:${page}`);
        return [];
      },
      fetchTx: async () => {
        throw new Error('unused');
      },
    };
    const group = new FallbackProvider([demeter, second], { warn: () => undefined });
    const follower = new Follower(group, new InMemoryCertificateStore(), { rollbackCheckIntervalMs: 0, reconcileIntervalMs: 0, log: () => undefined, warn: () => undefined });
    const result = await follower.step();
    expect(result.atTip).toBe(true);
    expect(urls.length).toBe(7); // the health check's tip request, one try and six retries, then the member is passed over
    expect(served.length).toBeGreaterThan(0);
  });
});

describe('script fetches under failover', () => {
  const member = (name: string, fetchNativeScript: () => Promise<unknown | null>) =>
    ({ name, getPageSize: () => 50, getTip: async () => tip, listPage: async () => [], fetchTx: async () => ({ txHash: 'x', blockHeight: 1, slot: 1 }), fetchNativeScript }) as ProviderClient & {
      fetchNativeScript(p: string): Promise<unknown | null>;
    };

  it('asks the next member when the run member errors', async () => {
    const group = new FallbackProvider(
      [member('a', async () => Promise.reject(Object.assign(new Error('503'), { status: 503 }))), member('b', async () => ({ type: 'all', scripts: [] }))],
      { warn: () => undefined }
    );
    const out = await group.run(async () => group.fetchNativeScript('p'));
    expect(out).toEqual({ type: 'all', scripts: [] });
    expect(group.name).toBe('b');
  });

  it('does not switch for a script the member does not have', async () => {
    const asked: string[] = [];
    const group = new FallbackProvider([member('a', async () => null), member('b', async () => (asked.push('b'), {}))], { warn: () => undefined });
    expect(await group.run(async () => group.fetchNativeScript('p'))).toBeNull();
    expect(asked).toEqual([]);
  });
});
