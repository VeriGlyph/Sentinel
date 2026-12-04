import { CertificateRecord } from '../models/certificate';

export interface ProviderCheckpoint {
  /** Provider-specific cursor (e.g., page number or slot) */
  cursor?: number;
  lastTxHash?: string;
}

export interface ProviderEvent {
  txHash: string;
  blockHeight: number;
  slot: number;
  /** Index of the transaction within its block, when the provider has said. */
  blockIndex?: number;
  metadataKey: number;
  payload: unknown;
  provider: string;
  observedAt: string;
  /** Set when the provider listed the transaction but has no JSON rendering of its metadata. */
  metadataUnavailable?: boolean;
}

/** One entry of a provider's listing of transactions that carry the metadata label. */
export interface LabelItem {
  txHash: string;
  metadataKey: number;
  /** Null when the provider has no JSON rendering of the metadata. */
  payload: unknown | null;
  /** Block height and slot when the listing carries them; the follower then does not call fetchTx. */
  blockHeight?: number;
  slot?: number;
  /** Index within the block, when the provider knows it for this item. */
  blockIndex?: number;
  /** The provider did not load the payload because `skipKnown` reported the item as known. */
  skipped?: boolean;
}

export interface TxPosition {
  txHash: string;
  blockHeight: number;
  slot: number;
  /** Index of the transaction within its block. Chain order is (blockHeight, blockIndex). */
  blockIndex?: number;
}

/** A provider has no record of the transaction (as opposed to a failed request). */
export class TxNotFoundError extends Error {
  /** Mirrors the HTTP status the poll loop in index.ts keys on. */
  readonly status = 404;
  constructor(public readonly txHash: string) {
    super(`transaction ${txHash} not found`);
    this.name = 'TxNotFoundError';
  }
}

/** Answers which of the given transaction hashes the caller already holds and does not need payloads for. */
export type SkipKnown = (txHashes: string[]) => Promise<Set<string>>;

export interface ProviderClient {
  name: string;
  /** Largest page the sync walk asks for when backfilling. */
  getPageSize(): number;
  /** Height and slot of the provider's newest block. Errors propagate; nothing is cached. */
  getTip(): Promise<{ height: number; slot: number }>;
  /**
   * One page of the label listing, 1-based, oldest first for 'asc' and newest first for 'desc'. A provider whose
   * listing does not carry the metadata may use `skipKnown` to avoid loading payloads the caller will discard;
   * items it reports as known come back with a null payload and must be ignored by the caller.
   */
  listPage(page: number, order: 'asc' | 'desc', count: number, skipKnown?: SkipKnown): Promise<LabelItem[]>;
  /** Block height and slot of one transaction. */
  fetchTx(txHash: string): Promise<TxPosition>;
}

export interface CertificateStore {
  upsertCertificate(record: CertificateRecord): Promise<void>;
  getCertificates(filters?: Record<string, unknown>): Promise<CertificateRecord[]>;
}
