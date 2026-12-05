import { readFileSync } from 'fs';
import path from 'path';
import { KoiosProvider } from '../src/providers/koios';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';
import { CorpusFile } from './helpers/registration-corpus';
import { fakeKoios } from './helpers/fake-koios';

/**
 * The registration corpus holds db-sync's JSON rendering, which is what Koios serves. Driving it through the
 * follower and the Koios provider must give every transaction the status and errors pinned for the Blockfrost path.
 */
const load = (network: string): CorpusFile =>
  JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'registrations', `${network}.json`), 'utf8'));

describe.each(['mainnet', 'preprod'])('registration corpus through Koios: %s', (network) => {
  const corpus = load(network);
  const realFetch = global.fetch;
  let requests: string[];
  let records: Awaited<ReturnType<InMemoryCertificateStore['getCertificates']>>;

  beforeAll(async () => {
    const k = fakeKoios();
    for (const t of corpus.txs) k.add({ hash: t.hash, height: t.block_height, slot: t.slot, index: t.block_index, json: t.metadatum_json ?? null });
    global.fetch = k.stub;
    const store = new InMemoryCertificateStore();
    const provider = new KoiosProvider({ network: 'preprod', metadataKey: 867, pageSize: 50, rateLimitPerSecond: 1000 });
    const follower = new Follower(provider, store, { reconcileIntervalMs: 0 });
    for (let guard = 0; guard < 100; guard++) if ((await follower.step()).atTip) break;
    records = await store.getCertificates();
    requests = [...k.requests];
  }, 120000);
  afterAll(() => {
    global.fetch = realFetch;
  });

  it('never asks for a script', () => {
    expect(requests.filter((r) => /script/.test(r))).toEqual([]);
  });

  it('stores every transaction once', () => {
    expect(records).toHaveLength(corpus.txs.length);
  });

  it('gives every transaction its pinned status', () => {
    const actual = Object.fromEntries(records.map((r) => [r.txHash, r.status]));
    expect(actual).toEqual(Object.fromEntries(corpus.txs.map((t) => [t.hash, t.pinned_status])));
  });

  it('gives every transaction its pinned errors', () => {
    const actual = Object.fromEntries(records.map((r) => [r.txHash, r.validationErrors ?? null]));
    expect(actual).toEqual(Object.fromEntries(corpus.txs.map((t) => [t.hash, t.pinned_errors ?? null])));
  });
});
