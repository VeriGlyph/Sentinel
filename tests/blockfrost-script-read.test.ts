import { BlockfrostProvider } from '../src/providers/blockfrost';
import { ingestProviderEvents } from '../src/services/certificate-ingestion';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { h, keyHash, policy, policyPayload } from './helpers/registrations';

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

  it('judges a registration that carries no script against the fetched script, as Koios does', async () => {
    global.fetch = (async () => new Response(JSON.stringify({ json: { type: 'sig', keyHash } }), { status: 200 })) as typeof fetch;
    const p = provider();
    const store = new InMemoryCertificateStore();
    const event = { txHash: h(1), blockHeight: 1, slot: 20, provider: 'blockfrost', metadataKey: 867, payload: policyPayload(1), observedAt: '2026-01-01T00:00:00.000Z' };
    const [res] = await ingestProviderEvents([event], store, { nativeScriptResolver: p });
    expect(res.record.status).toBe('valid');
  });
});

describe('looking for key hashes in a script', () => {
  it('does not take exponential time in the depth of nested scripts', async () => {
    let script: unknown = { type: 'sig', keyHash };
    for (let i = 0; i < 25; i++) script = { type: 'all', scripts: [script] };
    const store = new InMemoryCertificateStore();
    const event = { txHash: h(2), blockHeight: 1, slot: 20, provider: 'x', metadataKey: 867, payload: policyPayload(2), observedAt: '2026-01-01T00:00:00.000Z' };
    const started = Date.now();
    const [res] = await ingestProviderEvents([event], store, { nativeScriptResolver: { fetchNativeScript: async () => script } });
    expect(res.record.status).toBe('valid');
    expect(Date.now() - started).toBeLessThan(2000);
  }, 20_000);
});
