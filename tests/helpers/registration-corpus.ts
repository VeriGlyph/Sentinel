import { InMemoryCertificateStore } from '../../src/services/certificate-service';
import { ingestProviderEvents } from '../../src/services/certificate-ingestion';
import { ProviderEvent } from '../../src/providers/provider';
import { BlockfrostProvider } from '../../src/providers/blockfrost';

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

/** Builds an event the way BlockfrostProvider.pullSince does, from db-sync's tx_metadata.json. */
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

const BLOCKFROST_BASE = {
  mainnet: 'https://cardano-mainnet.blockfrost.io/api/v0',
  preprod: 'https://cardano-preprod.blockfrost.io/api/v0',
};
const TEST_PROJECT_ID = 'corpus-test';

/**
 * Answers the one request the resolver makes, GET {base}/scripts/{hash}/json with the project_id header,
 * the way Blockfrost does: {json: <script>} for a known script, 404 otherwise. Any other request throws.
 */
function blockfrostFetchStub(network: 'mainnet' | 'preprod', scripts: Record<string, unknown>): typeof fetch {
  const prefix = `${BLOCKFROST_BASE[network]}/scripts/`;
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const match = url.startsWith(prefix) && url.endsWith('/json') ? url.slice(prefix.length, -5) : null;
    if (!match || /[/?#]/.test(match) || headers.get('project_id') !== TEST_PROJECT_ID || (init?.method ?? 'GET') !== 'GET') {
      throw new Error(`unexpected request in corpus test: ${init?.method ?? 'GET'} ${url}`);
    }
    const script = scripts[match.toLowerCase()];
    if (script === undefined) {
      return new Response(JSON.stringify({ status_code: 404, error: 'Not Found', message: 'The requested component has not been found.' }), { status: 404 });
    }
    return new Response(JSON.stringify({ json: script }), { status: 200 });
  }) as typeof fetch;
}

/**
 * Runs the current pipeline over the corpus in chain order with a fresh in-memory store. Scripts are
 * resolved by the production BlockfrostProvider against a stubbed fetch, so provider behaviour is pinned too.
 */
export async function runPipeline(
  corpus: Pick<CorpusFile, 'network' | 'txs' | 'scripts'>
): Promise<Map<string, { status: Status; errors: string[] | null }>> {
  const store = new InMemoryCertificateStore();
  const provider = new BlockfrostProvider({
    projectId: TEST_PROJECT_ID,
    network: corpus.network,
    metadataKey: 867,
    rateLimitPerSecond: 1000,
  });
  const out = new Map<string, { status: Status; errors: string[] | null }>();
  const realFetch = global.fetch;
  global.fetch = blockfrostFetchStub(corpus.network, corpus.scripts);
  try {
    for (const tx of sortChainOrder(corpus.txs)) {
      // The Blockfrost provider skips items without json_metadata.
      if (!tx.metadatum_json) continue;
      const [res] = await ingestProviderEvents([toEvent(tx)], store, { nativeScriptResolver: provider });
      out.set(tx.hash, { status: res.record.status as Status, errors: res.record.validationErrors ?? null });
    }
  } finally {
    global.fetch = realFetch;
  }
  return out;
}
