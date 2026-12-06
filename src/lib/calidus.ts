import blakejs from 'blakejs';

/** CIP-151, 7. Calidus Key, Bech32 Encoding: the human-readable part of a Calidus id. */
export const CALIDUS_HRP = 'calidus';
/** Key type 1010 (stake pool) and credential type 0001 (key hash). */
export const CALIDUS_HEADER_BYTE = 0xa1;
/** CIP-151, 7. Calidus Key: a blank key of 32 zero bytes revokes without replacing. */
export const ZERO_CALIDUS_KEY = '0'.repeat(64);

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATORS[i];
  }
  return chk >>> 0;
}

function toFiveBitWords(bytes: Uint8Array): number[] {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  return words;
}

/** BIP-173 bech32 (the original checksum, not bech32m). */
export function bech32Encode(hrp: string, data: Uint8Array): string {
  const words = toFiveBitWords(data);
  const hrpExpanded = [...hrp].map((c) => c.charCodeAt(0) >>> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
  const mod = polymod([...hrpExpanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join('')}`;
}

/** A Calidus key as 64 lower case hex characters, or undefined when the text is not a 32-byte key. */
export function normaliseCalidusKey(key: string | undefined): string | undefined {
  if (typeof key !== 'string') return undefined;
  const hex = key.replace(/^0x/i, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : undefined;
}

export function isZeroCalidusKey(keyHex: string): boolean {
  return keyHex === ZERO_CALIDUS_KEY;
}

/**
 * The bech32 Calidus id of a stake pool's Calidus key (CIP-151, 7. Calidus Key, Bech32 Encoding): the header byte 0xa1
 * followed by the blake2b-224 hash of the key. The all-zero key has no id.
 */
export function calidusId(keyHex: string): string {
  const key = normaliseCalidusKey(keyHex);
  if (!key) throw new Error('a Calidus key is 32 bytes of hex');
  if (isZeroCalidusKey(key)) throw new Error('the all-zero Calidus key has no id');
  const hash = blakejs.blake2b(Buffer.from(key, 'hex'), undefined, 28);
  return bech32Encode(CALIDUS_HRP, Uint8Array.from([CALIDUS_HEADER_BYTE, ...hash]));
}
