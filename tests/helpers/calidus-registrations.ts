import cbor from 'cbor';
import nacl from 'tweetnacl';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { getHash, normalizeForSignature } from '../../src/lib/cip88';
import { hexToBytes } from '../../src/lib/hex';
import { ProviderEvent } from '../../src/providers/provider';
import { certificatesRouter } from '../../src/routes/certificates';

const kp = (seed: number) => nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

export const cold = kp(7);
export const coldHex = hex(cold.publicKey);
export const POOL = getHash(coldHex, 28);
export const ZERO = '0'.repeat(64);
export const key = (n: number) => hex(kp(100 + n).publicKey);

/** A v2 pool registration signed by the pool cold key with method 0 and a version-1 witness array. `k7` undefined omits key 7; a string is written as given. */
export function poolReg(nonce: number, k7?: string, opts: { badSig?: boolean; raw7?: unknown } = {}) {
  const p1: any = { 1: [1, `0x${POOL}`], 2: [], 3: [0], 4: nonce };
  if (opts.raw7 !== undefined) p1[7] = opts.raw7;
  else if (k7 !== undefined) p1[7] = `0x${k7}`;
  const payload: any = { 0: 2, 1: p1, 2: [[`0x${coldHex}`, '']] };
  const sig = nacl.sign.detached(hexToBytes(normalizeForSignature(payload[1], true)), cold.secretKey);
  if (opts.badSig) sig[0] ^= 1;
  payload[2][0][1] = `0x${hex(sig)}`;
  return payload;
}

/** A v1 native-script registration that names `scopeId` as its policy, carries a script the attacker controls, and is signed by the attacker. */
export function foreignPolicyReg(scopeId: string, nonce: number) {
  const att = kp(9);
  const attHex = hex(att.publicKey);
  const script = cbor.encode([0, Buffer.from(getHash(attHex, 28), 'hex')]).toString('hex');
  const x: any = { 1: { 1: [0, `0x${scopeId}`, [`0x${script}`]], 2: [], 3: [0], 4: nonce }, 2: [[`0x${attHex}`, '']] };
  x[2][0][1] = `0x${hex(nacl.sign.detached(hexToBytes(normalizeForSignature(x[1], false)), att.secretKey))}`;
  return x;
}

let n = 0;
export function ev(payload: unknown, at: { height: number; slot?: number; index?: number; tx?: string }): ProviderEvent {
  n++;
  return {
    txHash: at.tx ?? `${'e'.repeat(56)}${String(n).padStart(8, '0')}`,
    blockHeight: at.height,
    slot: at.slot ?? at.height * 10,
    blockIndex: at.index,
    provider: 'probe',
    metadataKey: 867,
    payload,
    observedAt: '2026-12-05T00:00:00.000Z',
  };
}

export async function serve(store: any) {
  const app = express();
  app.use('/certificates', certificatesRouter(store));
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/certificates/latest`;
  const get = async (query: string) => {
    const res = await fetch(`${base}?${query}`);
    const text = await res.text();
    let body: any;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  };
  const close = () => new Promise((resolve) => server.close(resolve));
  return { get, close };
}

export const summary = (r: { status: number; body: any }) =>
  r.status !== 200
    ? `${r.status}`
    : `data.nonce=${r.body.data?.nonce} data.key7=${(r.body.data?.parsedPayload?.calidusKey ?? '-').slice(0, 8)} calidus=${r.body.calidus?.status}:${(r.body.calidus?.key ?? '-').slice(0, 6)}@${r.body.calidus?.nonce ?? '-'}`;

/** A native-script registration whose scope names `scopeId` as the policy id while carrying a script that does not hash to it, with key 7 set; version 1 or 2. */
export function mismatchedPolicyReg(scopeId: string, nonce: number, version: 1 | 2, calidus: string) {
  const att = kp(9);
  const attHex = hex(att.publicKey);
  const script = cbor.encode([0, Buffer.from(getHash(attHex, 28), 'hex')]).toString('hex');
  const p1: any = { 1: [0, `0x${scopeId}`, [`0x${script}`]], 2: [], 3: [0], 4: nonce, 7: `0x${calidus}` };
  const x: any = version === 2 ? { 0: 2, 1: p1, 2: [[`0x${attHex}`, '']] } : { 1: p1, 2: [[`0x${attHex}`, '']] };
  x[2][0][1] = `0x${hex(nacl.sign.detached(hexToBytes(normalizeForSignature(x[1], false)), att.secretKey))}`;
  return x;
}
