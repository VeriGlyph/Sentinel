import { InMemoryCertificateStore } from '../../src/services/certificate-service';
import { ingestProviderEvents } from '../../src/services/certificate-ingestion';
import { ProviderEvent } from '../../src/providers/provider';

export type Status = 'valid' | 'invalid' | 'unparsed';

export interface CorpusTx {
  hash: string;
  block_height: number;
  slot: number;
  block_index: number;
  metadatum_cbor_hex: string;
  metadatum_json: unknown;
  /** db-sync's metadatum bytes occur verbatim in the transaction CBOR. */
  bytes_in_tx_cbor: boolean | null;
  /** The same bytes without the one-entry map header (a1190363) db-sync puts in front of the value. */
  value_in_tx_cbor: boolean | null;
  live_status: Status | null;
  live_errors: string[] | null;
  pinned_status: Status;
  pinned_errors: string[] | null;
}

export interface CorpusFile {
  network: 'mainnet' | 'preprod';
  cutoff_block_height: number;
  collected_on: string;
  sources: Record<string, string>;
  divergences: { tx: string; live: Status | null; pinned: Status; reason: string }[];
  scripts: Record<string, unknown>;
  txs: CorpusTx[];
}

export const sortChainOrder = (txs: CorpusTx[]): CorpusTx[] =>
  [...txs].sort((a, b) => a.block_height - b.block_height || a.block_index - b.block_index);

/** Builds an event the way the Blockfrost listing serves it, from db-sync's tx_metadata.json. */
export function toEvent(tx: CorpusTx): ProviderEvent {
  return {
    txHash: tx.hash,
    blockHeight: tx.block_height,
    slot: tx.slot,
    provider: 'blockfrost',
    metadataKey: 867,
    payload: tx.metadatum_json,
    observedAt: '2026-01-01T00:00:00.000Z',
  };
}

/**
 * Runs the current pipeline over the corpus in chain order with a fresh in-memory store. A native script
 * registration is judged against the chunks it carries and nothing is fetched.
 */
export async function runPipeline(
  corpus: Pick<CorpusFile, 'txs'>
): Promise<Map<string, { status: Status; errors: string[] | null }>> {
  const store = new InMemoryCertificateStore();
  const out = new Map<string, { status: Status; errors: string[] | null }>();
  for (const tx of sortChainOrder(corpus.txs)) {
    // The Blockfrost provider skips items without json_metadata.
    if (!tx.metadatum_json) continue;
    const [res] = await ingestProviderEvents([toEvent(tx)], store);
    out.set(tx.hash, { status: res.record.status as Status, errors: res.record.validationErrors ?? null });
  }
  return out;
}
