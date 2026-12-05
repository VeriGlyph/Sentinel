import { readFileSync } from 'fs';
import path from 'path';
import { CorpusFile, runPipeline } from './helpers/registration-corpus';

/**
 * Pins, per transaction, the status and errors the pipeline produces in production for every real label 867
 * registration on mainnet and preprod. A native script registration is judged against the script chunks it carries; no script is fetched.
 * A change to validation or to the provider has to update the pins deliberately. Two ways to repin:
 *   npx ts-node scripts/collect-registration-corpus.ts --repin-offline <mainnet|preprod>
 *     recomputes pinned_status and pinned_errors from the committed fixture, with no network or database access;
 *   npx ts-node scripts/collect-registration-corpus.ts <mainnet|preprod> --repin
 *     re-collects from Koios, db-sync and the live API, then repins.
 * Both rewrite the mainnet divergence list; a divergence needs a reason written by hand.
 */
const load = (network: string): CorpusFile =>
  JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'registrations', `${network}.json`), 'utf8'));

describe.each(['mainnet', 'preprod'])('registration corpus: %s', (network) => {
  const corpus = load(network);
  let results: Awaited<ReturnType<typeof runPipeline>>;

  beforeAll(async () => {
    results = await runPipeline(corpus);
  }, 120000);

  it('has the expected shape', () => {
    expect(corpus.network).toBe(network);
    expect(corpus.txs.length).toBeGreaterThan(0);
    expect(new Set(corpus.txs.map((t) => t.hash)).size).toBe(corpus.txs.length);
    expect(Math.max(...corpus.txs.map((t) => t.block_height))).toBeLessThanOrEqual(corpus.cutoff_block_height);
    for (const tx of corpus.txs) expect(tx.metadatum_cbor_hex).toMatch(/^([0-9a-f]{2})+$/);
  });

  it('gives every transaction its pinned status', () => {
    const actual = Object.fromEntries(corpus.txs.map((t) => [t.hash, results.get(t.hash)?.status]));
    const expected = Object.fromEntries(corpus.txs.map((t) => [t.hash, t.pinned_status]));
    expect(actual).toEqual(expected);
  });

  it('gives every transaction its pinned errors', () => {
    const actual = Object.fromEntries(corpus.txs.map((t) => [t.hash, results.get(t.hash)?.errors ?? null]));
    const expected = Object.fromEntries(corpus.txs.map((t) => [t.hash, t.pinned_errors ?? null]));
    expect(actual).toEqual(expected);
  });

  if (network === 'mainnet') {
    it('differs from the live service on exactly the listed transactions, each with a reason', () => {
      const differing = corpus.txs.filter((t) => t.pinned_status !== t.live_status).map((t) => t.hash).sort();
      expect(corpus.divergences.map((d) => d.tx).sort()).toEqual(differing);
      for (const d of corpus.divergences) {
        const tx = corpus.txs.find((t) => t.hash === d.tx)!;
        expect(d.live).toBe(tx.live_status);
        expect(d.pinned).toBe(tx.pinned_status);
        expect(d.reason.trim().length).toBeGreaterThan(0);
      }
    });
  }
});
