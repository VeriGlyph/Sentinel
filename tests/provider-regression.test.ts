import nacl from 'tweetnacl';
import { getHash, normalizeForSignature } from '../src/lib/cip88';
import { hexToBytes } from '../src/lib/hex';
import { ProviderClient } from '../src/providers/provider';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';
import { fakeKoios } from './helpers/fake-koios';
import { makeProvider } from './helpers/make-provider';

// With PROVIDER alone (or PROVIDERS naming one member) a backfill, a tip poll and a rollback check issue the
// request sequence the provider classes issued before failover existed. The expected sequences were recorded
// against the code without failover.

const h = (i: number) => i.toString(16).padStart(64, '0');
const pool = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(77));
const coldHex = Buffer.from(pool.publicKey).toString('hex');
const poolId = getHash(coldHex, 28);
function payload(nonce: number) {
  const key = Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(nonce)).publicKey).toString('hex');
  const x: any = { 0: 2, 1: { 1: [1, `0x${poolId}`], 2: [], 3: [0], 4: nonce, 7: `0x${key}` }, 2: [[`0x${coldHex}`, '']] };
  x[2][0][1] = `0x${Buffer.from(nacl.sign.detached(hexToBytes(normalizeForSignature(x[1], true)), pool.secretKey)).toString('hex')}`;
  return x;
}

interface Tx {
  hash: string;
  height: number;
  slot: number;
  index: number;
  json: unknown;
}
const chain = (): Tx[] => [1, 2, 3, 4, 5].map((i) => ({ hash: h(i), height: 5000 + i * 10, slot: (5000 + i * 10) * 20, index: 0, json: payload(i) }));

const hour = 3_600_000;
const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

/** The scenario: backfill in pages of 2, a tip poll that finds one new registration, a rollback check, then a rolled back transaction retired on its second sighting. */
async function scenario(provider: ProviderClient, txs: Tx[], mutate: { add: (t: Tx) => void; remove: (hash: string) => void }, requests: string[]) {
  const store = new InMemoryCertificateStore();
  let clock = 0;
  const follower = new Follower(provider, store, { now: () => clock, log: () => undefined, warn: () => undefined, sweepCount: 2, reconcileIntervalMs: 0 });
  for (let i = 0; i < 10; i++) if ((await follower.step()).atTip) break;
  mutate.add({ hash: h(6), height: 5060, slot: 5060 * 20, index: 0, json: payload(6) });
  await follower.step();
  clock += hour;
  await follower.step();
  mutate.remove(h(6));
  mutate.add({ hash: h(7), height: 5200, slot: 5200 * 20, index: 0, json: payload(7) });
  clock += hour;
  await follower.step();
  clock += 16 * 60_000;
  await follower.step();
  return (await store.getCertificates()).map((r) => `${r.txHash.slice(-1)}:${r.status}`).sort();
}

describe.each(['PROVIDER', 'PROVIDERS'] as const)('request sequences with a single provider set by %s', (via) => {
  it('blockfrost', async () => {
    const txs = chain();
    const requests: string[] = [];
    const base = 'https://cardano-preprod.blockfrost.io/api/v0';
    global.fetch = (async (input: unknown) => {
      const url = String(input);
      requests.push(url.slice(base.length));
      const sorted = [...txs].sort((a, b) => a.height - b.height);
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      let m: RegExpMatchArray | null;
      if ((m = url.match(/\/metadata\/txs\/labels\/867\?order=(asc|desc)&page=(\d+)&count=(\d+)/))) {
        const all = m[1] === 'desc' ? [...sorted].reverse() : sorted;
        const page = Number(m[2]);
        const count = Number(m[3]);
        const rows = all.slice((page - 1) * count, page * count).map((t) => ({ tx_hash: t.hash, label: '867', json_metadata: t.json }));
        return json(rows);
      }
      if (url.endsWith('/blocks/latest')) return json({ height: sorted[sorted.length - 1].height + 100, slot: sorted[sorted.length - 1].slot + 2000 });
      if ((m = url.match(/\/txs\/([0-9a-f]{64})$/))) {
        const t = txs.find((c) => c.hash === m![1]);
        return t ? json({ hash: t.hash, block: 'b', block_height: t.height, slot: t.slot, index: t.index }) : json({ status_code: 404 }, 404);
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;
    const provider = makeProvider('blockfrost', { pageSize: 2 }, via);
    const statuses = await scenario(
      provider,
      txs,
      { add: (t) => txs.push(t), remove: (hash) => txs.splice(txs.findIndex((c) => c.hash === hash), 1) },
      requests
    );
    if (process.env.RECORD) console.log(JSON.stringify({ requests, statuses }));
    expect({ requests, statuses }).toEqual(EXPECTED.blockfrost);
  });

  it('koios', async () => {
    const k = fakeKoios();
    global.fetch = k.stub;
    const txs = chain();
    txs.forEach((t) => k.add(t));
    const provider = makeProvider('koios', { pageSize: 2 }, via);
    const statuses = await scenario(
      provider,
      txs,
      { add: (t) => k.add(t), remove: (hash) => k.chain.splice(k.chain.findIndex((c) => c.hash === hash), 1) },
      k.requests
    );
    if (process.env.RECORD) console.log(JSON.stringify({ requests: k.requests, statuses }));
    expect({ requests: k.requests, statuses }).toEqual(EXPECTED.koios);
  });
});

const EXPECTED: Record<'blockfrost' | 'koios', { requests: string[]; statuses: string[] }> = {
  blockfrost: {
    requests: [
      "/metadata/txs/labels/867?order=desc&page=1&count=5",
      "/metadata/txs/labels/867?order=asc&page=1&count=2",
      "/txs/0000000000000000000000000000000000000000000000000000000000000001",
      "/txs/0000000000000000000000000000000000000000000000000000000000000002",
      "/metadata/txs/labels/867?order=asc&page=2&count=2",
      "/txs/0000000000000000000000000000000000000000000000000000000000000003",
      "/txs/0000000000000000000000000000000000000000000000000000000000000004",
      "/blocks/latest",
      "/metadata/txs/labels/867?order=desc&page=1&count=2",
      "/metadata/txs/labels/867?order=desc&page=2&count=2",
      "/metadata/txs/labels/867?order=desc&page=3&count=2",
      "/txs/0000000000000000000000000000000000000000000000000000000000000001",
      "/txs/0000000000000000000000000000000000000000000000000000000000000002",
      "/txs/0000000000000000000000000000000000000000000000000000000000000003",
      "/txs/0000000000000000000000000000000000000000000000000000000000000004",
      "/metadata/txs/labels/867?order=asc&page=3&count=2",
      "/txs/0000000000000000000000000000000000000000000000000000000000000005",
      "/metadata/txs/labels/867?order=desc&page=1&count=5",
      "/txs/0000000000000000000000000000000000000000000000000000000000000006",
      "/metadata/txs/labels/867?order=desc&page=2&count=5",
      "/metadata/txs/labels/867?order=desc&page=1&count=5",
      "/blocks/latest",
      "/metadata/txs/labels/867?order=desc&page=1&count=2",
      "/metadata/txs/labels/867?order=desc&page=2&count=2",
      "/metadata/txs/labels/867?order=desc&page=3&count=2",
      "/metadata/txs/labels/867?order=desc&page=4&count=2",
      "/txs/0000000000000000000000000000000000000000000000000000000000000001",
      "/txs/0000000000000000000000000000000000000000000000000000000000000002",
      "/txs/0000000000000000000000000000000000000000000000000000000000000003",
      "/txs/0000000000000000000000000000000000000000000000000000000000000004",
      "/txs/0000000000000000000000000000000000000000000000000000000000000005",
      "/txs/0000000000000000000000000000000000000000000000000000000000000006",
      "/metadata/txs/labels/867?order=desc&page=1&count=5",
      "/txs/0000000000000000000000000000000000000000000000000000000000000007",
      "/metadata/txs/labels/867?order=desc&page=2&count=5",
      "/blocks/latest",
      "/metadata/txs/labels/867?order=desc&page=1&count=2",
      "/metadata/txs/labels/867?order=desc&page=2&count=2",
      "/metadata/txs/labels/867?order=desc&page=3&count=2",
      "/metadata/txs/labels/867?order=desc&page=4&count=2",
      "/txs/0000000000000000000000000000000000000000000000000000000000000001",
      "/txs/0000000000000000000000000000000000000000000000000000000000000002",
      "/txs/0000000000000000000000000000000000000000000000000000000000000003",
      "/txs/0000000000000000000000000000000000000000000000000000000000000004",
      "/txs/0000000000000000000000000000000000000000000000000000000000000005",
      "/txs/0000000000000000000000000000000000000000000000000000000000000007",
      "/txs/0000000000000000000000000000000000000000000000000000000000000006",
      "/metadata/txs/labels/867?order=desc&page=1&count=5",
      "/blocks/latest",
      "/metadata/txs/labels/867?order=desc&page=1&count=2",
      "/metadata/txs/labels/867?order=desc&page=2&count=2",
      "/metadata/txs/labels/867?order=desc&page=3&count=2",
      "/metadata/txs/labels/867?order=desc&page=4&count=2",
      "/txs/0000000000000000000000000000000000000000000000000000000000000001",
      "/txs/0000000000000000000000000000000000000000000000000000000000000002",
      "/txs/0000000000000000000000000000000000000000000000000000000000000003",
      "/txs/0000000000000000000000000000000000000000000000000000000000000004",
      "/txs/0000000000000000000000000000000000000000000000000000000000000005",
      "/txs/0000000000000000000000000000000000000000000000000000000000000007",
      "/txs/0000000000000000000000000000000000000000000000000000000000000006",
    ],
    statuses: ["1:valid", "2:valid", "3:valid", "4:valid", "5:valid", "6:rolled_back", "7:valid"],
  },
  koios: {
    requests: [
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=6&offset=0",
      "GET /tx_by_metalabel?_label=867&order=block_height.asc,tx_hash.asc&limit=3&offset=0",
      "POST /tx_info",
      "POST /tx_metadata",
      "GET /tx_by_metalabel?_label=867&order=block_height.asc,tx_hash.asc&limit=4&offset=1",
      "POST /tx_info",
      "POST /tx_metadata",
      "GET /tip",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=3&offset=0",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=1",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=3",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "GET /tx_by_metalabel?_label=867&order=block_height.asc,tx_hash.asc&limit=4&offset=3",
      "POST /tx_info",
      "POST /tx_metadata",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=6&offset=0",
      "POST /tx_info",
      "POST /tx_metadata",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=7&offset=4",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=6&offset=0",
      "GET /tip",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=3&offset=0",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=1",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=3",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=5",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=6&offset=0",
      "POST /tx_info",
      "POST /tx_metadata",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=7&offset=4",
      "GET /tip",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=3&offset=0",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=1",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=3",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=5",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=6&offset=0",
      "GET /tip",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=3&offset=0",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=1",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=3",
      "GET /tx_by_metalabel?_label=867&order=block_height.desc,tx_hash.desc&limit=4&offset=5",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
      "POST /tx_info",
    ],
    statuses: ["1:valid", "2:valid", "3:valid", "4:valid", "5:valid", "6:rolled_back", "7:valid"],
  },
};
