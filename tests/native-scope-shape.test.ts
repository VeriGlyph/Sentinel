import { validateCip88 } from '../src/lib/cip88';
import { ProviderEvent } from '../src/providers/provider';
import { ingestProviderEvents } from '../src/services/certificate-ingestion';
import { InMemoryCertificateStore } from '../src/services/certificate-service';
import { Follower } from '../src/services/follower';
import { applyScopeChange } from '../src/services/rejudge';
import { h, Member, policy, policyPayload, poolPayload, poolId, scriptCbor, START } from './helpers/fake-member';

const event = (n: number, payload: unknown, height = 100 + n): ProviderEvent => ({
  txHash: h(n),
  blockHeight: height,
  slot: height * 20,
  provider: 'test',
  metadataKey: 867,
  payload,
  observedAt: '2026-01-01T00:00:00.000Z',
});

/** A native script registration whose scope is replaced; the signature no longer matches, which is judged after the scope. */
const withScope = (scope: unknown) => {
  const p = policyPayload(1);
  p[1][1] = scope;
  return p;
};

const rule = (text: string) => expect.stringContaining(text);

describe('the shape of a native script scope', () => {
  const rejected: [string, unknown, string][] = [
    ['two elements', [0, `0x${policy}`], 'exactly three elements'],
    ['four elements', [0, `0x${policy}`, [`0x${scriptCbor}`], []], 'exactly three elements'],
    ['the script as one byte string', [0, `0x${policy}`, `0x${scriptCbor}`], 'not a single byte string'],
    ['the script as a number', [0, `0x${policy}`, 7], 'must be an array of byte-string chunks'],
    ['the script as a map', [0, `0x${policy}`, { 0: 1 }], 'must be an array of byte-string chunks'],
    ['the script as null', [0, `0x${policy}`, null], 'must be an array of byte-string chunks'],
    ['no chunks', [0, `0x${policy}`, []], 'at least one chunk'],
    ['a chunk with an odd number of hex digits', [0, `0x${policy}`, ['0x820']], 'odd number of hex digits'],
    ['a chunk that is not hex', [0, `0x${policy}`, ['hello there']], 'not text'],
    ['a chunk that is a number', [0, `0x${policy}`, [5]], 'must be a byte string'],
    ['an empty chunk', [0, `0x${policy}`, ['0x']], 'is empty'],
    ['an empty text chunk', [0, `0x${policy}`, ['']], 'is empty'],
    ['one good chunk and one empty one', [0, `0x${policy}`, [`0x${scriptCbor}`, '0x']], 'native script chunk 1 is empty'],
    ['a chunk of 65 bytes', [0, `0x${policy}`, [`0x${'ab'.repeat(65)}`]], 'is 65 bytes'],
    ['a stake pool scope with three elements', undefined, 'exactly two elements'],
  ];

  it.each(rejected)('is invalid with %s', async (_name, scope, message) => {
    const payload = scope === undefined ? { ...poolPayload(1), 1: { ...poolPayload(1)[1], 1: [1, `0x${poolId}`, []] } } : withScope(scope);
    const store = new InMemoryCertificateStore();
    const [res] = await ingestProviderEvents([event(1, payload)], store);
    expect(res.record.status).toBe('invalid');
    expect(res.record.validationErrors).toEqual([rule(message)]);
    // The registration is rejected for the shape of its scope only, so the row keeps the scope it names.
    expect(res.record.scopeId).toBe(scope === undefined ? poolId : policy);
    expect(res.record.scopeType).toBe(scope === undefined ? 'pool' : 'policy');
    expect(res.record.certificateType).toBe(scope === undefined ? 'cip-151' : 'cip-88');
  });

  it('keeps no scope when the policy id itself is not a 28-byte hex string', async () => {
    const store = new InMemoryCertificateStore();
    const [res] = await ingestProviderEvents([event(1, withScope([0, '0x1234', [`0x${scriptCbor}`], []]))], store);
    expect(res.record.status).toBe('invalid');
    expect(res.record.scopeId).toBeUndefined();
    expect(res.record.certificateType).toBe('unknown');
  });

  it.each([
    ['one element', [2]],
    ['four elements', [2, 'x', 'y', 'z']],
    ['five elements', [9, 'a', 'b', 'c', 'd']],
  ])('leaves an unknown scope type with %s unparsed, whatever its length', async (_name, scope) => {
    const store = new InMemoryCertificateStore();
    const [res] = await ingestProviderEvents([event(1, withScope(scope))], store);
    expect(res.record.status).toBe('unparsed');
    expect(res.record.validationErrors).toEqual([rule('unsupported scope id')]);
    expect(res.record.scopeId).toBeUndefined();
  });

  it.each([
    ['two elements', (id: string) => [1, id]],
    ['three elements', (id: string) => [1, id, []]],
  ])('gives a version 1 stake pool scope with %s no scope and the version error', async (_name, scope) => {
    const payload = { ...poolPayload(1), 0: 1 };
    payload[1] = { ...payload[1], 1: scope(`0x${poolId}`) };
    const store = new InMemoryCertificateStore();
    const [res] = await ingestProviderEvents([event(1, payload)], store);
    expect(res.record.status).toBe('invalid');
    expect(res.record.validationErrors).toEqual(['version 1 only supports native_script scope']);
    expect(res.record.scopeId).toBeUndefined();
    expect(res.record.certificateType).toBe('unknown');
  });

  describe('a row rejected for the shape of its scope', () => {
    const rejectedEvent = () => event(1, withScope([0, `0x${policy}`, `0x${scriptCbor}`]));

    it('is found by its scope but counts for nothing: no nonce, no latest certificate', async () => {
      const store = new InMemoryCertificateStore();
      const [bad] = await ingestProviderEvents([rejectedEvent()], store);
      expect(bad.record.status).toBe('invalid');
      expect(await store.getCertificates({ scopeId: policy })).toHaveLength(1);
      expect(await store.getMaxNonce(policy, "policy")).toBeUndefined();
      expect(await store.getLatestCertificate(policy, undefined, "policy")).toBeUndefined();
      // A later well-formed registration with the lowest nonce is not blocked by it.
      const [good] = await ingestProviderEvents([event(2, policyPayload(1), 200)], store);
      expect(good.record.status).toBe('valid');
      expect((await store.getLatestCertificate(policy, undefined, "policy"))?.txHash).toBe(h(2));
    });

    it('is retired and judged again with its scope without becoming live', async () => {
      const store = new InMemoryCertificateStore();
      await ingestProviderEvents([rejectedEvent(), event(2, policyPayload(1), 200), event(3, policyPayload(2), 300)], store);
      const result = await applyScopeChange(store, { retire: new Set([`${h(2)}-867`]) }, policy);
      expect(result.rejudged).toBe(1);
      const statuses = Object.fromEntries((await store.getCertificates({ scopeId: policy })).map((r) => [r.txHash, r.status]));
      expect(statuses).toEqual({ [h(1)]: 'invalid', [h(2)]: 'rolled_back', [h(3)]: 'valid' });
    });
  });

  it('accepts a chunk of exactly 64 bytes, with or without the 0x prefix', () => {
    for (const chunk of [`0x${'ab'.repeat(64)}`, 'ab'.repeat(64), '0xAB']) {
      const r = validateCip88({ 867: withScope([0, `0x${policy}`, [chunk]]) });
      expect(r.ok).toBe(true);
      expect(r.data?.scope.policyScripts).toEqual([chunk]);
    }
  });

  it('judges a Buffer chunk list from a CBOR path as byte strings, and a bare Buffer as the single byte string', () => {
    const buf = Buffer.from(scriptCbor, 'hex');
    const ok = validateCip88({ 867: withScope([0, Buffer.from(policy, 'hex'), [buf]]) });
    expect(ok.ok).toBe(true);
    expect(ok.data?.scope.policyScripts).toEqual([scriptCbor]);
    const bare = validateCip88({ 867: withScope([0, Buffer.from(policy, 'hex'), buf]) });
    expect(bare.ok).toBe(false);
    expect(bare.errors).toEqual([rule('not a single byte string')]);
    expect(validateCip88({ 867: withScope([0, Buffer.from(policy, 'hex'), [Buffer.alloc(0)]]) }).errors).toEqual([rule('is empty')]);
    expect(validateCip88({ 867: withScope([0, Buffer.from(policy, 'hex'), [Buffer.alloc(65)]]) }).errors).toEqual([rule('is 65 bytes')]);
  });

  it('keeps a well-formed three element scope valid', async () => {
    const store = new InMemoryCertificateStore();
    const [res] = await ingestProviderEvents([event(1, policyPayload(1))], store);
    expect(res.record.status).toBe('valid');
    expect(res.record.scopeId).toBe(policy);
  });
});

describe('a native script registration is judged only against the chunks it carries', () => {
  it('never asks the provider for the script, with or without chunks', async () => {
    const chain = [
      { hash: h(1), height: 1000, slot: 20000, index: 0, payload: policyPayload(1) },
      { hash: h(2), height: 1010, slot: 20200, index: 0, payload: withScope([0, `0x${policy}`, []]) },
    ];
    const member = new Member('koios', chain, 10, () => START);
    const spy = jest.spyOn(member, 'fetchNativeScript');
    const store = new InMemoryCertificateStore();
    const follower = new Follower(member, store, { reconcileIntervalMs: 0, rollbackCheckIntervalMs: 0 });
    for (let i = 0; i < 5; i++) if ((await follower.step()).atTip) break;
    const rows = Object.fromEntries((await store.getCertificates()).map((r) => [r.txHash, r.status]));
    expect(rows).toEqual({ [h(1)]: 'valid', [h(2)]: 'invalid' });
    expect(spy).not.toHaveBeenCalled();
  });
});
