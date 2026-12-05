import { BlockfrostProvider } from '../src/providers/blockfrost';

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

const tip = { height: 10, slot: 200 };
const provider = (backoff = 5) =>
  new BlockfrostProvider({ projectId: 'k', network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000, rateLimitBackoffMs: backoff });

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
});
