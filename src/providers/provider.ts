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
}

export interface TxPosition {
  txHash: string;
  blockHeight: number;
  slot: number;
}

export interface ProviderClient {
  name: string;
  /** Largest page the sync walk asks for when backfilling. */
  getPageSize(): number;
  /** One page of the label listing, 1-based, oldest first for 'asc' and newest first for 'desc'. */
  listPage(page: number, order: 'asc' | 'desc', count: number): Promise<LabelItem[]>;
  /** Block height and slot of one transaction. */
  fetchTx(txHash: string): Promise<TxPosition>;
}

export interface CertificateStore {
  upsertCertificate(record: CertificateRecord): Promise<void>;
  getCertificates(filters?: Record<string, unknown>): Promise<CertificateRecord[]>;
}
