export type CertificateStatus = 'valid' | 'invalid' | 'unparsed' | 'rolled_back';

/** Stored for a registration whose transaction the provider no longer lists and no longer finds on chain. */
export const ROLLED_BACK_MESSAGE = 'transaction is no longer on chain (rolled back)';

/** The kind of scope a registration names: a native-script policy or a stake pool. */
export type ScopeType = 'policy' | 'pool';

export interface CertificateRecord {
  id: string;
  txHash: string;
  blockHeight: number;
  slot: number;
  /** Position within the block; undefined until the provider has said. */
  blockIndex?: number;
  provider: string;
  metadataKey: number;
  rawPayload: unknown;
  parsedPayload?: unknown;
  certificateType?: string;
  status: CertificateStatus;
  validationErrors?: string[];
  observedAt: string;
  validatedAt?: string;
  scopeType?: string;
  scopeId?: string;
  nonce?: number;
}

/** The JSON text the store writes for a record, produced once by ingestion so the store never serialises the payloads again. */
export interface SerialisedRecord {
  rawPayload: string;
  parsedPayload: string | null;
  validationErrors: string | null;
  signatureVerifiedBy: string | null;
}
