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

/** A listing came back empty although the store holds registrations: the provider has lost its data or is serving the wrong chain. */
export class EmptyListingError extends Error {
  constructor(public readonly provider: string) {
    super(`${provider} listed no registrations although some are stored`);
    this.name = 'EmptyListingError';
  }
}

/** Answers which of the given transaction hashes the caller already holds and does not need payloads for. */
export type SkipKnown = (txHashes: string[]) => Promise<Set<string>>;

/** The newest block of a provider. `time` is its block time in Unix seconds, when the provider says. */
export interface TipInfo {
  height: number;
  slot: number;
  time?: number;
}

export interface ProviderClient {
  name: string;
  /** Largest page the sync walk asks for when backfilling. */
  getPageSize(): number;
  /** Height and slot of the provider's newest block. Errors propagate; nothing is cached. */
  getTip(): Promise<TipInfo>;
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

/** What other providers say about a transaction the run's provider could not find. */
export interface CrossCheck {
  /** Some other provider has the transaction: its position, and who gave it. */
  found?: { position: TxPosition; provider: string };
  /** At least one other provider also reports it not found, and its own tip is deep enough past the transaction. */
  corroborated: boolean;
}

/**
 * A provider that fails over between members. The follower runs each poll and each rollback check as one `run`, on
 * one member, and the run is repeated on the next member when the first fails. `name` is the member that serves
 * the current run, so stored rows record who supplied them.
 */
export interface FailoverProvider extends ProviderClient {
  /** Stable key of this group for the saved cursor; independent of member order. */
  readonly checkpointKey: string;
  /** Runs `fn` on one member, then on the next when it fails, each member at most once. `member` is the one serving this attempt. */
  run<T>(fn: (member: string) => Promise<T>): Promise<T>;
  /** Records that the current run's member failed in a way the caller handled itself (a swallowed error, an empty listing). Returns whether it counted: an error from the store does not. */
  noteFailure(err: unknown): boolean;
  /**
   * Asks the members other than the current one, which are not cooling down, about a transaction the current one could
   * not find. A member counts only with a fresh tip, and its "not found" only when it also finds one of `proofs`,
   * transactions the current member lists and stores.
   */
  crossCheck(txHash: string, deepEnough: (tip: TipInfo) => boolean, proofs?: TxPosition[]): Promise<CrossCheck>;
}
