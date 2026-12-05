import { BlockfrostProvider } from '../src/providers/blockfrost';
import { containsAnyKeyHash } from '../src/services/certificate-ingestion';
import { keyHash, policy } from './helpers/registrations';

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

const provider = () => new BlockfrostProvider({ projectId: 'k', network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000 });

describe('a native script served by a Blockfrost-shaped API', () => {
  it('is read from the json field of /scripts/{hash}/json', async () => {
    global.fetch = (async () => new Response(JSON.stringify({ json: { type: 'sig', keyHash } }), { status: 200 })) as typeof fetch;
    expect(await provider().fetchNativeScript(policy)).toEqual({ type: 'sig', keyHash });
  });

  it('is null for a script the API does not have', async () => {
    global.fetch = (async () => new Response('{"status_code":404}', { status: 404 })) as typeof fetch;
    expect(await provider().fetchNativeScript(policy)).toBeNull();
  });
});

describe('looking for key hashes in a script', () => {
  it('does not take exponential time in the depth of nested scripts', async () => {
    let script: unknown = { type: 'sig', keyHash };
    for (let i = 0; i < 25; i++) script = { type: 'all', scripts: [script] };
    const started = Date.now();
    expect(containsAnyKeyHash([script], [keyHash])).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  }, 20_000);
});
