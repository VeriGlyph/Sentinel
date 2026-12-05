// Signed registrations shared by the tests: a pool registration and a native-script policy registration.
import cbor from 'cbor';
import nacl from 'tweetnacl';
import { getHash, normalizeForSignature } from '../../src/lib/cip88';
import { hexToBytes } from '../../src/lib/hex';

export const h = (i: number) => i.toString(16).padStart(64, '0');
const cold = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(50));
const coldHex = Buffer.from(cold.publicKey).toString('hex');
export const poolId = getHash(coldHex, 28);

/** A signed CIP-151 pool registration with nonce `nonce`. */
export function poolPayload(nonce: number) {
  const key = Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill((nonce % 200) + 1)).publicKey).toString('hex');
  const payload: any = { 0: 2, 1: { 1: [1, `0x${poolId}`], 2: [], 3: [0], 4: nonce, 7: `0x${key}` }, 2: [[`0x${coldHex}`, '']] };
  payload[2][0][1] = `0x${Buffer.from(nacl.sign.detached(hexToBytes(normalizeForSignature(payload[1], true)), cold.secretKey)).toString('hex')}`;
  return payload;
}

const polKp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(66));
export const polKeyHex = Buffer.from(polKp.publicKey).toString('hex');
export const keyHash = getHash(polKeyHex, 28);
export const scriptCbor = cbor.encode([0, Buffer.from(keyHash, 'hex')]).toString('hex');
export const policy = getHash('00' + scriptCbor, 28);

/** A v1 registration for a native-script policy that carries its script as one chunk, signed by the policy key. */
export function policyPayload(nonce: number) {
  const x: any = { 1: { 1: [0, `0x${policy}`, [`0x${scriptCbor}`]], 2: [], 3: [0], 4: nonce }, 2: [[`0x${polKeyHex}`, '']] };
  x[2][0][1] = `0x${Buffer.from(nacl.sign.detached(hexToBytes(normalizeForSignature(x[1], false)), polKp.secretKey)).toString('hex')}`;
  return x;
}
