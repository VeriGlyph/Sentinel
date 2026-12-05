import cbor from 'cbor';
import nacl from 'tweetnacl';
import { getHash, normalizeForSignature } from '../src/lib/cip88';
import { hexToBytes } from '../src/lib/hex';
import { KoiosProvider } from '../src/providers/koios';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';
import { fakeKoios } from './helpers/fake-koios';

/**
 * With one provider the rollback check keeps the cadence it had before providers could fail over: while a candidate
 * is pending the check runs again as soon as the confirmation delay has passed since the last check, however many
 * checks have run since. The expected numbers were measured on the code before failover existed.
 */
const h = (i: number) => i.toString(16).padStart(64, '0');
const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(66));
const keyHex = Buffer.from(kp.publicKey).toString('hex');
const keyHash = getHash(keyHex, 28);
const scriptCbor = cbor.encode([0, Buffer.from(keyHash, 'hex')]).toString('hex');
const policy = getHash('00' + scriptCbor, 28);
function policyPayload(nonce: number) {
  const x: any = { 1: { 1: [0, `0x${policy}`, [`0x${scriptCbor}`]], 2: [], 3: [0], 4: nonce }, 2: [[`0x${keyHex}`, '']] };
  x[2][0][1] = `0x${Buffer.from(nacl.sign.detached(hexToBytes(normalizeForSignature(x[1], false)), kp.secretKey)).toString('hex')}`;
  return x;
}

interface Scenario {
  intervalMs: number;
  confirmMs: number;
  /** The store refuses the transaction that applies the change after the registration is rolled back, so the scope cannot be judged again. */
  applyFails: boolean;
  /** 1-based numbers of the /tip requests, counted from the rollback, that fail. */
  failTips?: number[];
}

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

async function run(s: Scenario) {
  const scripts: Record<string, unknown> = { [policy]: { type: 'sig', keyHash } };
  const k = fakeKoios(scripts);
  let counting = false;
  let tipRequests = 0;
  global.fetch = (async (input: unknown, init?: RequestInit) => {
    if (counting && String(input).endsWith('/tip') && (init?.method ?? 'GET') === 'GET' && s.failTips?.includes(++tipRequests)) return new Response('{"message":"stubbed failure"}', { status: 500 });
    return k.stub(input as string, init);
  }) as typeof fetch;
  [1, 2, 3].forEach((i) => k.add({ hash: h(i), height: 1000 + i * 20, slot: (1000 + i * 20) * 20, index: 0, json: policyPayload(i) }));
  // A later transaction that is not a registration, so the tip is deep enough past the rolled back one.
  k.add({ hash: h(9), height: 1300, slot: 26000, index: 0, json: { junk: 1 } });
  const provider = new KoiosProvider({ network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000, pageSize: 10 });
  const store = new InMemoryCertificateStore();
  let clock = 1_700_000_000_000;
  const warns: string[] = [];
  const f = new Follower(provider, store, {
    now: () => clock,
    reconcileIntervalMs: 0,
    rollbackCheckIntervalMs: s.intervalMs,
    rollbackConfirmMs: s.confirmMs,
    log: () => undefined,
    warn: (m) => warns.push(m),
  });
  for (let i = 0; i < 3; i++) {
    await f.step();
    clock += 60_000;
  }
  k.chain.splice(k.chain.findIndex((c) => c.hash === h(1)), 1);
  if (s.applyFails) {
    store.withTransaction = async () => {
      throw new Error('store unavailable');
    };
  }
  clock += 3_600_000;
  counting = true;
  const tips = () => k.requests.filter((r) => r === 'GET /tip').length;
  const perHour: number[] = [];
  for (let hr = 0; hr < 3; hr++) {
    const before = tips();
    for (let i = 0; i < 60; i++) {
      await f.step();
      clock += 60_000;
    }
    perHour.push(tips() - before);
  }
  const statuses = (await store.getCertificates()).map((r) => `${r.txHash.slice(-1)}:${r.status}`).sort();
  return { perHour, applyFailures: warns.filter((w) => w.startsWith('could not apply')).length, statuses };
}

describe('rollback check cadence with a single provider', () => {
  it('re-checks every confirmation delay while a retirement cannot be applied', async () => {
    const r = await run({ intervalMs: 3_600_000, confirmMs: 900_000, applyFails: true });
    expect(r).toEqual({ perHour: [4, 4, 4], applyFailures: 11, statuses: ['1:valid', '2:valid', '3:valid', '9:invalid'] });
  });

  it('re-checks every confirmation delay after a confirmation check that failed', async () => {
    const r = await run({ intervalMs: 3_600_000, confirmMs: 900_000, applyFails: false, failTips: [2] });
    expect(r).toEqual({ perHour: [2, 1, 1], applyFailures: 0, statuses: ['1:rolled_back', '2:valid', '3:valid', '9:invalid'] });
  });

  it('follows the confirmation delay when the interval is shorter than it', async () => {
    const r = await run({ intervalMs: 600_000, confirmMs: 1_800_000, applyFails: false });
    expect(r).toEqual({ perHour: [6, 6, 6], applyFailures: 0, statuses: ['1:rolled_back', '2:valid', '3:valid', '9:invalid'] });
  });
});
