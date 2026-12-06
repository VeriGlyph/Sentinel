import { AddressInfo } from 'net';
import express from 'express';
import nacl from 'tweetnacl';
import { getHash, normalizeForSignature } from '../src/lib/cip88';
import { hexToBytes } from '../src/lib/hex';
import { BlockfrostProvider } from '../src/providers/blockfrost';
import { KoiosProvider } from '../src/providers/koios';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';
import { fakeKoios } from './helpers/fake-koios';

// The rollback check against the real provider classes, with the failures a deployment can hit: a base URL
// that answers 404 everywhere, an empty Koios, and same-block registrations that Koios lists in hash order.

const h = (i: number) => i.toString(16).padStart(64, '0');
const calidus = (n: number) => Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(n)).publicKey).toString('hex');

const pool = (seed: number) => {
  const cold = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  const coldHex = Buffer.from(cold.publicKey).toString('hex');
  return { cold, coldHex, poolId: getHash(coldHex, 28) };
};
function payload(p: ReturnType<typeof pool>, nonce: number, key = nonce) {
  const x: any = { 0: 2, 1: { 1: [1, `0x${p.poolId}`], 2: [], 3: [0], 4: nonce, 7: `0x${calidus(key)}` }, 2: [[`0x${p.coldHex}`, '']] };
  x[2][0][1] = `0x${Buffer.from(nacl.sign.detached(hexToBytes(normalizeForSignature(x[1], true)), p.cold.secretKey)).toString('hex')}`;
  return x;
}

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

const hour = 3_600_000;

describe('a Blockfrost base URL that answers 404 everywhere', () => {
  const pools = [0, 1, 2, 3, 4, 5].map((i) => pool(100 + i));
  const chain = pools.map((p, i) => ({ hash: h(i + 1), height: 1000 + i * 5000, slot: (1000 + i * 5000) * 20, payload: payload(p, i + 1) }));

  it('retires nothing, hour after hour, and recovers when the URL is fixed', async () => {
    const state = { broken: false };
    const app = express();
    app.use((_req, res, next) => (state.broken ? res.status(404).json({ status_code: 404 }) : next()));
    app.get('/api/v0/metadata/txs/labels/867', (req, res) => {
      const all = req.query.order === 'desc' ? [...chain].reverse() : chain;
      const page = Number(req.query.page ?? 1);
      const count = Number(req.query.count ?? 100);
      res.json(all.slice((page - 1) * count, page * count).map((t) => ({ tx_hash: t.hash, label: '867', json_metadata: t.payload })));
    });
    app.get('/api/v0/blocks/latest', (_req, res) => res.json({ height: 40000, slot: 800000 }));
    app.get('/api/v0/txs/:hash', (req, res) => {
      const t = chain.find((c) => c.hash === req.params.hash);
      if (!t) return res.status(404).json({ status_code: 404 });
      res.json({ hash: t.hash, block: 'b', block_height: t.height, slot: t.slot, index: 0 });
    });
    const server = app.listen(0);
    try {
      const store = new InMemoryCertificateStore();
      let clock = 0;
      const provider = new BlockfrostProvider({
        projectId: 'x',
        network: 'mainnet',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`,
        metadataKey: 867,
        rateLimitPerSecond: 1000,
      });
      const follower = new Follower(provider, store, { now: () => clock, warn: () => undefined, log: () => undefined });
      for (let i = 0; i < 10; i++) if ((await follower.step()).atTip) break;
      const statuses = async () => (await store.getCertificates()).map((r) => r.status);
      expect(await statuses()).toEqual(Array(6).fill('valid'));
      state.broken = true;
      for (let n = 0; n < 7; n++) {
        clock += hour;
        await follower.step().catch(() => undefined); // page 1 answering 404 fails the poll loudly; the check still runs
        expect(await statuses()).toEqual(Array(6).fill('valid'));
      }
      state.broken = false;
      clock += hour;
      await follower.step();
      expect(await statuses()).toEqual(Array(6).fill('valid'));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('Koios', () => {
  async function run(txs: { hash: string; height: number; slot: number; index: number; json: unknown }[]) {
    const k = fakeKoios();
    global.fetch = k.stub;
    txs.forEach((t) => k.add(t));
    const store = new InMemoryCertificateStore();
    let clock = 0;
    const warns: string[] = [];
    const follower = new Follower(new KoiosProvider({ network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000 }), store, {
      now: () => clock,
      warn: (m) => warns.push(m),
      log: () => undefined,
    });
    for (let i = 0; i < 10; i++) if ((await follower.step()).atTip) break;
    const sweep = async () => {
      clock += hour;
      await follower.step();
      clock += 16 * 60_000; // a candidate is retired by the check that follows its first sighting after the confirmation delay
      await follower.step();
    };
    const status = async (hash: string) => (await store.getCertificates({ txHash: hash }))[0]?.status;
    return { k, store, warns, sweep, status };
  }

  it('retires nothing when Koios answers an empty listing for everything', async () => {
    const p = pool(31);
    const s = await run([1, 2, 3].map((i) => ({ hash: h(i), height: 1000 * i, slot: 20000 * i, index: 0, json: payload(p, i) })));
    s.k.chain.length = 0;
    await s.sweep();
    await s.sweep();
    expect(await Promise.all([1, 2, 3].map((i) => s.status(h(i))))).toEqual(['valid', 'valid', 'valid']);
    expect(s.warns.join(' ')).toMatch(/listed no registrations|rollback check failed/);
  });

  it('retires a rolled back transaction on the first check, with no cached position in the way', async () => {
    const p = pool(32);
    const s = await run([1, 2, 3].map((i) => ({ hash: h(i), height: 1000 * i, slot: 20000 * i, index: 0, json: payload(p, i) })));
    for (let i = 0; i < 3; i++) await s.sweep(); // quiet polls and checks, with every position fetched once
    s.k.chain.splice(s.k.chain.findIndex((c) => c.hash === h(3)), 1);
    s.k.add({ hash: h(4), height: 4000, slot: 80000, index: 0, json: payload(pool(33), 1) }); // the tip moves on
    await s.sweep();
    expect(await s.status(h(3))).toBe('rolled_back');
    expect(await s.status(h(2))).toBe('valid');
  });

  it('orders registrations of one block by their index, not by the hash order Koios lists them in', async () => {
    const p = pool(34);
    const early = 'b'.repeat(64);
    const replay = 'a'.repeat(64); // sorts before early by hash
    const s = await run([
      { hash: 'f'.repeat(64), height: 100, slot: 2000, index: 0, json: payload(p, 1, 1) },
      { hash: early, height: 200, slot: 4000, index: 0, json: payload(p, 2, 2) },
      { hash: replay, height: 200, slot: 4000, index: 1, json: payload(p, 2, 3) },
    ]);
    expect([await s.status(early), await s.status(replay)]).toEqual(['valid', 'invalid']);
    s.k.chain.splice(0, 1); // the first registration is rolled back
    await s.sweep();
    expect(await s.status('f'.repeat(64))).toBe('rolled_back');
    expect([await s.status(early), await s.status(replay)]).toEqual(['valid', 'invalid']);
    expect((await s.store.getLatestCertificate(p.poolId, undefined, "pool"))?.txHash).toBe(early);
  });
});
