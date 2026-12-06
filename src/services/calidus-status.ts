import { CertificateRecord } from '../models/certificate';
import { calidusId, isZeroCalidusKey, normaliseCalidusKey } from '../lib/calidus';

export interface CalidusState {
  status: 'none' | 'active' | 'revoked';
  /** Hex, only when active. */
  key?: string;
  /** Bech32 Calidus id, only when active. */
  id?: string;
  /** The registration that set the status; absent when the status is none. */
  txHash?: string;
  nonce?: number;
}

/**
 * The order in which valid registrations of a scope count: by nonce (CIP-151, 7. Calidus Key: the highest nonce valid
 * registration is the active one; STA-004), and by chain position (block height, index in the block, slot) only when
 * nonces are equal, which valid rows of one scope never are.
 */
export function nonceOrder(a: CertificateRecord, b: CertificateRecord): number {
  return (
    (a.nonce ?? -1) - (b.nonce ?? -1) ||
    a.blockHeight - b.blockHeight ||
    (a.blockIndex ?? 0) - (b.blockIndex ?? 0) ||
    a.slot - b.slot ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** The valid registration that counts for a scope at `upToSlot`, from rows of that scope only. */
export function latestValid(records: CertificateRecord[], upToSlot?: number): CertificateRecord | undefined {
  return records
    .filter((r) => r.status === 'valid' && (upToSlot === undefined || r.slot <= upToSlot))
    .sort(nonceOrder)
    .pop();
}

/**
 * The Calidus state of a stake pool scope from its stored registrations, by nonce. Only a valid registration changes it:
 * a version 2 registration with a key sets it (CIP-151, 7. Calidus Key), an all-zero key revokes without replacing it (the
 * IMPORTANT NOTE of that section), and a registration that omits key 7 leaves it as it was.
 */
export function calidusStateOf(records: CertificateRecord[], upToSlot?: number): CalidusState {
  let state: CalidusState = { status: 'none' };
  const valid = records
    .filter((r) => r.status === 'valid' && (upToSlot === undefined || r.slot <= upToSlot))
    .sort(nonceOrder);
  for (const record of valid) {
    const parsed = record.parsedPayload as { version?: number; calidusKey?: string } | undefined;
    if (!parsed || parsed.version !== 2) continue;
    const key = normaliseCalidusKey(parsed.calidusKey);
    if (!key) continue;
    state = isZeroCalidusKey(key)
      ? { status: 'revoked', txHash: record.txHash, nonce: record.nonce }
      : { status: 'active', key, id: calidusId(key), txHash: record.txHash, nonce: record.nonce };
  }
  return state;
}
